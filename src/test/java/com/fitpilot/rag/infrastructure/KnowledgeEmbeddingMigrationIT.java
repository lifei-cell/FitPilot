package com.fitpilot.rag.infrastructure;

import com.fitpilot.rag.domain.KnowledgeModels.DocumentVersion;
import com.fitpilot.rag.domain.KnowledgeModels.SearchHit;
import com.fitpilot.rag.domain.RagCorpus;
import com.fitpilot.rag.infrastructure.KnowledgeEmbeddingRepository.ChunkVector;
import org.flywaydb.core.Flyway;
import org.junit.jupiter.api.Test;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.transaction.support.TransactionTemplate;
import org.testcontainers.containers.PostgreSQLContainer;
import org.testcontainers.junit.jupiter.Container;
import org.testcontainers.junit.jupiter.Testcontainers;
import org.testcontainers.utility.DockerImageName;

import java.util.List;
import java.util.OptionalInt;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;

@Testcontainers(disabledWithoutDocker = true)
class KnowledgeEmbeddingMigrationIT {
    @Container static final PostgreSQLContainer<?> POSTGRES = new PostgreSQLContainer<>(
            DockerImageName.parse("pgvector/pgvector:pg17").asCompatibleSubstituteFor("postgres"));

    @Test
    void preservesUnknownLegacyVectorsAndIsolatesPreparedModels() {
        var source = new DriverManagerDataSource(POSTGRES.getJdbcUrl(), POSTGRES.getUsername(), POSTGRES.getPassword());
        Flyway.configure().dataSource(source).target("23").load().migrate();
        var jdbc = new JdbcTemplate(source);
        UUID document = UUID.randomUUID();
        UUID chunk = UUID.randomUUID();
        jdbc.update("""
                INSERT INTO knowledge_document(id,external_id,title,category,source_url,source_license,format,content_hash,raw_content)
                VALUES (?, 'old-doc', 'Legacy', 'test-space', 'https://example.org/source', 'CC-BY', 'TEXT', repeat('0',64), 'legacy')
                """, document);
        jdbc.update("""
                INSERT INTO knowledge_chunk(id,document_id,chunk_type,ordinal,content,lexical_text,embedding,char_count)
                VALUES (?,?,'CHILD',0,'legacy','legacy',array_prepend(1::real,array_fill(0::real,ARRAY[383]))::vector,6)
                """, chunk, document);

        Flyway.configure().dataSource(source).load().migrate();
        var repository = new KnowledgeEmbeddingRepository(jdbc);
        var transactions = new TransactionTemplate(new DataSourceTransactionManager(source));
        var version = new DocumentVersion(document, 1);
        float[] query = new float[384];
        query[0] = 1;
        float[] alternate = new float[384];
        alternate[0] = -1;
        assertThat(jdbc.queryForObject("SELECT embedding IS NOT NULL FROM knowledge_chunk WHERE id=?", Boolean.class, chunk)).isTrue();
        assertThat(repository.search("model-a", query, null, 5, RagCorpus.LIVE)).isEmpty();
        assertThat(repository.missing(version, "model-a", RagCorpus.LIVE)).hasSize(1);

        OptionalInt storedA = transactions.execute(status -> repository.storeIfCurrent(version, "model-a", RagCorpus.LIVE,
                List.of(new ChunkVector(chunk, query))));
        assertThat(storedA).isEqualTo(OptionalInt.of(1));
        assertThat(repository.search("model-b", query, null, 5, RagCorpus.LIVE)).isEmpty();
        OptionalInt storedB = transactions.execute(status -> repository.storeIfCurrent(version, "model-b", RagCorpus.LIVE,
                List.of(new ChunkVector(chunk, alternate))));
        assertThat(storedB).isEqualTo(OptionalInt.of(1));
        assertThat(repository.search("model-a", query, null, 5, RagCorpus.LIVE)).containsExactly(new SearchHit(chunk, 1));
        assertThat(repository.search("model-b", query, null, 5, RagCorpus.LIVE)).containsExactly(new SearchHit(chunk, -1));
        assertThat(repository.search("model-b", query, "other-category", 5, RagCorpus.LIVE)).isEmpty();

        jdbc.update("UPDATE knowledge_document SET version=2 WHERE id=?", document);
        OptionalInt stale = transactions.execute(status -> repository.storeIfCurrent(version, "late-model", RagCorpus.LIVE,
                List.of(new ChunkVector(chunk, query))));
        assertThat(stale).isEmpty();
        jdbc.update("DELETE FROM knowledge_chunk WHERE id=?", chunk);
        assertThat(jdbc.queryForObject("SELECT count(*) FROM knowledge_chunk_embedding", Long.class)).isZero();
    }
}
