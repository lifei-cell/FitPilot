package com.fitpilot.rag.infrastructure;

import com.fitpilot.rag.domain.KnowledgeModels.DocumentVersion;
import com.fitpilot.rag.domain.KnowledgeModels.SearchHit;
import com.fitpilot.rag.domain.RagCorpus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.SqlParameterValue;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Transactional;

import java.sql.Types;
import java.util.List;
import java.util.OptionalInt;
import java.util.UUID;

@Repository
public class KnowledgeEmbeddingRepository {
    private final JdbcTemplate jdbc;

    public KnowledgeEmbeddingRepository(JdbcTemplate jdbc) { this.jdbc = jdbc; }

    int insert(UUID chunkId, String spaceKey, float[] embedding) {
        return jdbc.update("""
                INSERT INTO knowledge_chunk_embedding(chunk_id,space_key,embedding) VALUES (?,?,?::vector)
                ON CONFLICT (chunk_id,space_key) DO NOTHING
                """, chunkId, spaceKey, vectorLiteral(embedding));
    }

    public List<SearchHit> search(String spaceKey, float[] embedding, String category, int limit, RagCorpus corpus) {
        if (vectorIsZero(embedding)) return List.of();
        // Let PostgreSQL infer vector so a generic plan does not parse a string for every candidate.
        var vector = new SqlParameterValue(Types.OTHER, vectorLiteral(embedding));
        // Rank eligible rows by exact distance without materializing the full set of vectors.
        return jdbc.query("""
                WITH nearest AS (
                    SELECT e.chunk_id, e.embedding <=> ?::vector AS distance
                    FROM knowledge_chunk_embedding e
                    JOIN knowledge_chunk c ON c.id=e.chunk_id
                    JOIN knowledge_document d ON d.id=c.document_id
                    WHERE e.space_key=? AND c.chunk_type='CHILD' AND d.corpus_scope=?
                      AND d.lifecycle_status='ACTIVE'
                      AND (CAST(? AS text) IS NULL OR LOWER(d.category)=LOWER(?))
                      AND (d.effective_from IS NULL OR d.effective_from<=CURRENT_TIMESTAMP)
                      AND (d.expires_at IS NULL OR d.expires_at>CURRENT_TIMESTAMP)
                      AND vector_norm(e.embedding)>0
                    ORDER BY distance, e.chunk_id LIMIT ?
                )
                SELECT chunk_id, 1 - distance AS score
                FROM nearest ORDER BY distance, chunk_id
                """, (rs, row) -> new SearchHit(rs.getObject(1, UUID.class), rs.getDouble(2)),
                vector, spaceKey, corpus.key(), category, category, limit);
    }

    public List<ChunkInput> missing(DocumentVersion doc, String spaceKey, RagCorpus corpus) {
        return jdbc.query("""
                SELECT c.id,d.title,c.heading,c.content FROM knowledge_chunk c
                JOIN knowledge_document d ON d.id=c.document_id
                WHERE d.id=? AND d.version=? AND d.corpus_scope=? AND c.chunk_type='CHILD'
                  AND NOT EXISTS (SELECT 1 FROM knowledge_chunk_embedding e WHERE e.chunk_id=c.id AND e.space_key=?)
                ORDER BY c.ordinal
                """, (rs, row) -> new ChunkInput(rs.getObject(1, UUID.class), rs.getString(2),
                rs.getString(3), rs.getString(4)), doc.id(), doc.version(), corpus.key(), spaceKey);
    }

    @Transactional
    public OptionalInt storeIfCurrent(DocumentVersion doc, String spaceKey, RagCorpus corpus, List<ChunkVector> vectors) {
        // Document replacement and deletion both lock this row before touching its chunks.
        boolean current = Boolean.TRUE.equals(jdbc.query("""
                SELECT 1 FROM knowledge_document WHERE id=? AND version=? AND corpus_scope=?
                  AND lifecycle_status='ACTIVE' AND (expires_at IS NULL OR expires_at>CURRENT_TIMESTAMP)
                FOR UPDATE
                """, rs -> { return rs.next(); }, doc.id(), doc.version(), corpus.key()));
        if (!current) return OptionalInt.empty();
        int inserted = 0;
        for (ChunkVector vector : vectors) inserted += insert(vector.chunkId(), spaceKey, vector.values());
        return OptionalInt.of(inserted);
    }

    private String vectorLiteral(float[] vector) {
        StringBuilder value = new StringBuilder(vector.length * 12).append('[');
        for (int i = 0; i < vector.length; i++) {
            if (i > 0) value.append(',');
            value.append(Float.toString(vector[i]));
        }
        return value.append(']').toString();
    }

    private boolean vectorIsZero(float[] vector) {
        for (float coordinate : vector) if (coordinate != 0) return false;
        return true;
    }

    public record ChunkInput(UUID chunkId, String title, String heading, String content) {}
    public record ChunkVector(UUID chunkId, float[] values) {}
}
