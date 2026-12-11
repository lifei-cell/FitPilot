package com.fitpilot.rag.infrastructure;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fitpilot.rag.domain.KnowledgeModels;
import com.fitpilot.rag.domain.KnowledgeModels.DocumentVersion;
import com.fitpilot.rag.domain.KnowledgeModels.IndexClaim;
import com.fitpilot.rag.domain.RagCorpus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.namedparam.NamedParameterJdbcTemplate;
import org.springframework.stereotype.Repository;
import org.springframework.transaction.annotation.Transactional;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.time.LocalDateTime;

@Repository
public class KnowledgeRepository {
    private final JdbcTemplate jdbc;
    private final NamedParameterJdbcTemplate namedJdbc;
    private final ObjectMapper json;
    private final KnowledgeEmbeddingRepository embeddings;

    public KnowledgeRepository(JdbcTemplate jdbc, NamedParameterJdbcTemplate namedJdbc, ObjectMapper json,
                               KnowledgeEmbeddingRepository embeddings) {
        this.jdbc = jdbc;
        this.namedJdbc = namedJdbc;
        this.json = json;
        this.embeddings = embeddings;
    }

    @Transactional
    public DocumentVersion replace(DocumentWrite document, List<KnowledgeModels.StoredChunk> chunks,
                                   RagCorpus corpus, String spaceKey) {
        int childCount = (int) chunks.stream().filter(chunk -> "CHILD".equals(chunk.chunkType())).count();
        String metadata = writeJson(document.metadata());
        DocumentVersion written = jdbc.queryForObject("""
                INSERT INTO knowledge_document(id, external_id, corpus_scope, title, category, source_url,
                  source_license, format, content_hash, raw_content, metadata, publisher, trust_level,
                  effective_from, expires_at, index_slot_count)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?, ?, ?, ?, ?)
                ON CONFLICT (corpus_scope, external_id) DO UPDATE SET
                  title=excluded.title, category=excluded.category, source_url=excluded.source_url,
                  source_license=excluded.source_license, format=excluded.format, content_hash=excluded.content_hash,
                  raw_content=excluded.raw_content, metadata=excluded.metadata, index_status='PENDING', index_error=NULL,
                  indexed_at=NULL, index_claim_token=NULL,
                  index_slot_count=greatest(knowledge_document.index_slot_count, excluded.index_slot_count),
                  version=knowledge_document.version+1, publisher=excluded.publisher, trust_level=excluded.trust_level,
                  effective_from=excluded.effective_from, expires_at=excluded.expires_at,
                  lifecycle_status='ACTIVE', deleted_at=NULL, updated_at=CURRENT_TIMESTAMP
                RETURNING id, version
                """, (rs, row) -> new DocumentVersion(rs.getObject(1, UUID.class), rs.getInt(2)),
                document.id(), document.externalId(), corpus.key(), document.title(), document.category(),
                document.sourceUrl(), document.sourceLicense(), document.format(), document.contentHash(),
                document.rawContent(), metadata, document.publisher(), document.trustLevel(),
                document.effectiveFrom(), document.expiresAt(), childCount);
        UUID id = written.id();
        if (written.version() > 1) {
            jdbc.update("DELETE FROM rag_deletion_task WHERE document_id=?", id);
            jdbc.update("DELETE FROM knowledge_chunk WHERE document_id=?", id);
        }
        jdbc.update("""
                INSERT INTO knowledge_document_revision(id,document_id,version,title,category,source_url,source_license,
                  publisher,trust_level,effective_from,expires_at,format,content_hash,raw_content,metadata)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?::jsonb)
                """, UUID.randomUUID(), id, written.version(), document.title(), document.category(), document.sourceUrl(),
                document.sourceLicense(), document.publisher(), document.trustLevel(), document.effectiveFrom(),
                document.expiresAt(), document.format(), document.contentHash(), document.rawContent(), metadata);
        for (KnowledgeModels.StoredChunk chunk : chunks) {
            insertChunk(id, chunk);
            if (chunk.embedding() != null) embeddings.insert(chunk.id(), spaceKey, chunk.embedding());
        }
        return written;
    }

    private void insertChunk(UUID documentId, KnowledgeModels.StoredChunk chunk) {
        jdbc.update("""
                INSERT INTO knowledge_chunk(id, document_id, parent_chunk_id, chunk_type, ordinal, heading,
                  content, lexical_text, char_count)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """, chunk.id(), documentId, chunk.parentChunkId(), chunk.chunkType(), chunk.ordinal(),
                chunk.heading(), chunk.content(), chunk.lexicalText(), chunk.content().length());
    }

    public Optional<KnowledgeModels.Document> findDocument(UUID id, RagCorpus corpus) {
        return jdbc.query("SELECT * FROM knowledge_document WHERE id=? AND corpus_scope=?",
                this::singleDocument, id, corpus.key());
    }

    public List<KnowledgeModels.Document> listDocuments(int limit) {
        return jdbc.query("SELECT * FROM knowledge_document WHERE corpus_scope=? ORDER BY updated_at DESC LIMIT ?",
                (rs, row) -> mapDocument(rs), RagCorpus.LIVE.key(), limit);
    }

    public List<DocumentVersion> documentsMissingEmbeddings(String spaceKey, RagCorpus corpus, int limit) {
        return jdbc.query("""
                SELECT d.id,d.version FROM knowledge_document d
                WHERE d.corpus_scope=? AND d.lifecycle_status='ACTIVE'
                  AND (d.expires_at IS NULL OR d.expires_at>CURRENT_TIMESTAMP)
                  AND EXISTS (SELECT 1 FROM knowledge_chunk c
                              WHERE c.document_id=d.id AND c.chunk_type='CHILD'
                                AND NOT EXISTS (SELECT 1 FROM knowledge_chunk_embedding e
                                                WHERE e.chunk_id=c.id AND e.space_key=?))
                ORDER BY d.updated_at,d.id LIMIT ?
                """, (rs, row) -> new DocumentVersion(rs.getObject(1, UUID.class), rs.getInt(2)),
                corpus.key(), spaceKey, limit);
    }

    public long countDocumentsMissingEmbeddings(String spaceKey, RagCorpus corpus) {
        Long count = jdbc.queryForObject("""
                SELECT COUNT(*) FROM knowledge_document d
                WHERE d.corpus_scope=? AND d.lifecycle_status='ACTIVE'
                  AND (d.expires_at IS NULL OR d.expires_at>CURRENT_TIMESTAMP)
                  AND EXISTS (SELECT 1 FROM knowledge_chunk c
                              WHERE c.document_id=d.id AND c.chunk_type='CHILD'
                                AND NOT EXISTS (SELECT 1 FROM knowledge_chunk_embedding e
                                                WHERE e.chunk_id=c.id AND e.space_key=?))
                """, Long.class, corpus.key(), spaceKey);
        return count == null ? 0 : count;
    }

    public int countChunks(UUID documentId, String type) {
        Integer count = jdbc.queryForObject(
                "SELECT COUNT(*) FROM knowledge_chunk WHERE document_id=? AND chunk_type=?",
                Integer.class, documentId, type);
        return count == null ? 0 : count;
    }

    public List<DocumentVersion> retryCandidates(int limit) {
        return jdbc.query("""
                SELECT id,version FROM knowledge_document
                WHERE lifecycle_status='ACTIVE' AND (expires_at IS NULL OR expires_at>CURRENT_TIMESTAMP)
                  AND corpus_scope<>'legacy-evaluation'
                  AND (index_status IN ('PENDING', 'FAILED')
                    OR (index_status='INDEXING' AND updated_at < CURRENT_TIMESTAMP - INTERVAL '5 minutes'))
                ORDER BY updated_at LIMIT ?
                """, (rs, row) -> new DocumentVersion(rs.getObject(1, UUID.class), rs.getInt(2)), limit);
    }

    @Transactional
    public Optional<IndexClaim> claimIndexing(DocumentVersion document, boolean reindex) {
        UUID token = UUID.randomUUID();
        Integer slotCount = jdbc.query("""
                UPDATE knowledge_document SET index_status='INDEXING', index_error=NULL, index_claim_token=?,
                  updated_at=CURRENT_TIMESTAMP
                WHERE id=? AND version=? AND lifecycle_status='ACTIVE'
                  AND (expires_at IS NULL OR expires_at>CURRENT_TIMESTAMP)
                  AND (index_status IN ('PENDING', 'FAILED') OR (? AND index_status='INDEXED')
                  OR (index_status='INDEXING' AND updated_at < CURRENT_TIMESTAMP - INTERVAL '5 minutes'))
                RETURNING index_slot_count
                """, rs -> rs.next() ? rs.getInt(1) : null, token, document.id(), document.version(), reindex);
        if (slotCount == null) return Optional.empty();
        return Optional.of(new IndexClaim(document, token, slotCount, chunksForIndex(document)));
    }

    public boolean markIndexed(IndexClaim claim) {
        return jdbc.update("""
                UPDATE knowledge_document SET index_status='INDEXED', indexed_at=CURRENT_TIMESTAMP,
                  index_error=NULL, index_claim_token=NULL, updated_at=CURRENT_TIMESTAMP
                WHERE id=? AND version=? AND lifecycle_status='ACTIVE'
                  AND index_status='INDEXING' AND index_claim_token=?
                """, claim.document().id(), claim.document().version(), claim.token()) == 1;
    }

    public boolean markFailed(IndexClaim claim, Throwable failure) {
        String message = failure.getMessage() == null ? failure.getClass().getSimpleName() : failure.getMessage();
        return jdbc.update("""
                UPDATE knowledge_document SET index_status='FAILED', index_error=?, index_claim_token=NULL,
                  updated_at=CURRENT_TIMESTAMP
                WHERE id=? AND version=? AND lifecycle_status='ACTIVE'
                  AND index_status='INDEXING' AND index_claim_token=?
                """, message.substring(0, Math.min(1000, message.length())), claim.document().id(),
                claim.document().version(), claim.token()) == 1;
    }

    private List<KnowledgeModels.IndexChunk> chunksForIndex(DocumentVersion document) {
        return jdbc.query("""
                SELECT c.id, c.document_id, d.title, d.category, c.heading, c.content, c.lexical_text,
                       d.source_url, d.source_license, d.publisher, d.trust_level, d.version, d.expires_at,
                       d.corpus_scope
                FROM knowledge_chunk c JOIN knowledge_document d ON d.id=c.document_id
                WHERE c.document_id=? AND d.version=? AND c.chunk_type='CHILD' ORDER BY c.ordinal
                """, (rs, row) -> new KnowledgeModels.IndexChunk(
                rs.getObject(1, UUID.class), rs.getObject(2, UUID.class), rs.getString(3), rs.getString(4),
                rs.getString(5), rs.getString(6), rs.getString(7), rs.getString(8), rs.getString(9),
                rs.getString(10), rs.getString(11), rs.getInt(12),
                rs.getTimestamp(13) == null ? null : rs.getTimestamp(13).toLocalDateTime(), rs.getString(14)),
                document.id(), document.version());
    }

    public Map<UUID, KnowledgeModels.ChunkContext> contexts(List<UUID> chunkIds, RagCorpus corpus) {
        if (chunkIds.isEmpty()) return Map.of();
        List<KnowledgeModels.ChunkContext> rows = namedJdbc.query("""
                SELECT c.id, p.id, d.id, d.title, d.category, c.heading, c.content, p.content,
                       d.source_url, d.source_license, d.publisher, d.trust_level, d.version, d.expires_at
                FROM knowledge_chunk c
                JOIN knowledge_chunk p ON p.id=c.parent_chunk_id AND p.document_id=c.document_id
                JOIN knowledge_document d ON d.id=c.document_id
                WHERE c.id IN (:ids)
                  AND d.corpus_scope=:scope AND d.lifecycle_status='ACTIVE'
                  AND (d.effective_from IS NULL OR d.effective_from<=CURRENT_TIMESTAMP)
                  AND (d.expires_at IS NULL OR d.expires_at>CURRENT_TIMESTAMP)
                """, Map.of("ids", chunkIds, "scope", corpus.key()), (rs, row) -> new KnowledgeModels.ChunkContext(
                rs.getObject(1, UUID.class), rs.getObject(2, UUID.class), rs.getObject(3, UUID.class),
                rs.getString(4), rs.getString(5), rs.getString(6), rs.getString(7), rs.getString(8),
                rs.getString(9), rs.getString(10), rs.getString(11), rs.getString(12), rs.getInt(13),
                rs.getTimestamp(14) == null ? null : rs.getTimestamp(14).toLocalDateTime()));
        Map<UUID, KnowledgeModels.ChunkContext> result = new LinkedHashMap<>();
        rows.forEach(row -> result.put(row.chunkId(), row));
        return result;
    }

    @Transactional
    public boolean requestDelete(UUID id, RagCorpus corpus) {
        Integer version = jdbc.query("""
                UPDATE knowledge_document SET lifecycle_status='DELETE_PENDING',index_status='PENDING',
                  index_claim_token=NULL,updated_at=CURRENT_TIMESTAMP
                WHERE id=? AND corpus_scope=? AND lifecycle_status NOT IN ('DELETE_PENDING','DELETED')
                RETURNING version
                """, rs -> rs.next() ? rs.getInt(1) : null, id, corpus.key());
        if (version == null) return false;
        jdbc.update("DELETE FROM knowledge_chunk WHERE document_id=?", id);
        jdbc.update("""
                INSERT INTO rag_deletion_task(id,document_id,document_version) VALUES (?,?,?)
                ON CONFLICT(document_id) DO UPDATE SET id=excluded.id,document_version=excluded.document_version,
                  status='PENDING',attempt_count=0,next_attempt_at=CURRENT_TIMESTAMP,
                  last_error=NULL,updated_at=CURRENT_TIMESTAMP
                """, UUID.randomUUID(), id, version);
        return true;
    }

    private Optional<KnowledgeModels.Document> singleDocument(ResultSet rs) throws SQLException {
        return rs.next() ? Optional.of(mapDocument(rs)) : Optional.empty();
    }

    private KnowledgeModels.Document mapDocument(ResultSet rs) throws SQLException {
        return new KnowledgeModels.Document(
                rs.getObject("id", UUID.class), rs.getString("external_id"), rs.getString("title"),
                rs.getString("category"), rs.getString("source_url"), rs.getString("source_license"),
                rs.getString("format"), rs.getString("content_hash"), rs.getString("raw_content"),
                readMetadata(rs.getString("metadata")), rs.getString("index_status"), rs.getString("index_error"),
                rs.getInt("version"), rs.getString("publisher"), rs.getString("trust_level"),
                lifecycle(rs), timestamp(rs, "effective_from"), timestamp(rs, "expires_at"),
                rs.getTimestamp("created_at").toLocalDateTime(),
                rs.getTimestamp("updated_at").toLocalDateTime(),
                rs.getTimestamp("indexed_at") == null ? null : rs.getTimestamp("indexed_at").toLocalDateTime());
    }

    private String writeJson(Map<String, String> metadata) {
        try { return json.writeValueAsString(metadata == null ? Map.of() : metadata); }
        catch (Exception exception) { throw new IllegalArgumentException("invalid document metadata", exception); }
    }

    private Map<String, String> readMetadata(String value) {
        try { return json.readValue(value, new TypeReference<>() {}); }
        catch (Exception exception) { throw new IllegalStateException("invalid stored metadata", exception); }
    }

    public record DocumentWrite(
            UUID id, String externalId, String title, String category, String sourceUrl, String sourceLicense,
            String format, String contentHash, String rawContent, Map<String, String> metadata, String publisher,
            String trustLevel, LocalDateTime effectiveFrom, LocalDateTime expiresAt) {}

    private String lifecycle(ResultSet rs) throws SQLException {
        String status = rs.getString("lifecycle_status");
        LocalDateTime expiresAt = timestamp(rs, "expires_at");
        return "ACTIVE".equals(status) && expiresAt != null && !expiresAt.isAfter(LocalDateTime.now()) ? "EXPIRED" : status;
    }
    private LocalDateTime timestamp(ResultSet rs, String column) throws SQLException {
        return rs.getTimestamp(column) == null ? null : rs.getTimestamp(column).toLocalDateTime();
    }
}
