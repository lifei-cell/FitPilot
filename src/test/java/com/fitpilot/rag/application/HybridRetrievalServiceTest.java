package com.fitpilot.rag.application;

import com.fitpilot.observability.FitPilotMetrics;
import com.fitpilot.rag.config.RagProperties;
import com.fitpilot.rag.domain.KnowledgeModels;
import com.fitpilot.rag.domain.RagCorpus;
import com.fitpilot.rag.domain.RagTuningProfile;
import com.fitpilot.rag.embedding.EmbeddingProvider;
import com.fitpilot.rag.infrastructure.ElasticsearchKnowledgeIndex;
import com.fitpilot.rag.infrastructure.KnowledgeEmbeddingRepository;
import com.fitpilot.rag.infrastructure.KnowledgeRepository;
import com.fitpilot.rag.infrastructure.RagGovernanceRepository;
import com.fitpilot.rag.processing.TextAnalyzer;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.util.LinkedHashMap;
import java.util.List;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.*;

class HybridRetrievalServiceTest {
    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void failedSingleChannelDoesNotSilentlyUseDisabledAlternative(boolean lexicalOnly) {
        var repository = mock(KnowledgeRepository.class);
        var vectors = mock(KnowledgeEmbeddingRepository.class);
        var lexical = mock(ElasticsearchKnowledgeIndex.class);
        var embeddings = mock(EmbeddingProvider.class);
        var service = new HybridRetrievalService(repository, vectors, lexical, embeddings, new TextAnalyzer(),
                new RagProperties(), mock(FitPilotMetrics.class), mock(RagGovernanceRepository.class));
        if (lexicalOnly) when(lexical.search(anyString(), isNull(), anyInt(), eq(RagCorpus.LIVE)))
                .thenThrow(new IllegalStateException("offline"));
        else when(embeddings.embed(anyString())).thenThrow(new IllegalStateException("offline"));
        var profile = new RagTuningProfile("single-channel", 2400, 700, 100, 60,
                lexicalOnly ? 1 : 0, lexicalOnly ? 0 : 1, "NONE");
        assertThatThrownBy(() -> service.searchOffline("rpe", 5, null, profile))
                .isInstanceOfSatisfying(com.fitpilot.common.exception.BusinessException.class,
                        failure -> assertThat(failure.errorCode()).isEqualTo(
                                com.fitpilot.common.exception.ErrorCode.RAG_RETRIEVAL_UNAVAILABLE));
        if (lexicalOnly) verify(embeddings, never()).embed(anyString());
        else verifyNoInteractions(lexical);
    }

    @ParameterizedTest
    @ValueSource(booleans = {true, false})
    void zeroWeightDisablesChannelRatherThanKeepingItsCandidatesOrCost(boolean lexicalOnly) {
        var repository = mock(KnowledgeRepository.class);
        var vectors = mock(KnowledgeEmbeddingRepository.class);
        var lexical = mock(ElasticsearchKnowledgeIndex.class);
        var embeddings = mock(EmbeddingProvider.class);
        var analyzer = new TextAnalyzer();
        var service = new HybridRetrievalService(repository, vectors, lexical, embeddings, analyzer,
                new RagProperties(), mock(FitPilotMetrics.class), mock(RagGovernanceRepository.class));
        var profile = new RagTuningProfile("single-channel", 2400, 700, 100, 60,
                lexicalOnly ? 1 : 0, lexicalOnly ? 0 : 1, "NONE");
        var result = service.searchOffline("rpe", 5, null, profile);
        assertThat(result.retrievalMode()).isEqualTo(lexicalOnly ? "BM25_ONLY" : "VECTOR_ONLY");
        if (lexicalOnly) {
            verify(embeddings, never()).embed(anyString());
            verifyNoInteractions(vectors);
        } else verifyNoInteractions(lexical);
    }

    @Test
    void usesTrustOnlyAsBoundedRerankSignalAndPersistsRetrieval() {
        KnowledgeRepository repository = mock(KnowledgeRepository.class);
        KnowledgeEmbeddingRepository vectors = mock(KnowledgeEmbeddingRepository.class);
        ElasticsearchKnowledgeIndex elasticsearch = mock(ElasticsearchKnowledgeIndex.class);
        EmbeddingProvider embeddings = mock(EmbeddingProvider.class);
        TextAnalyzer analyzer = mock(TextAnalyzer.class);
        FitPilotMetrics metrics = mock(FitPilotMetrics.class);
        RagGovernanceRepository governance = mock(RagGovernanceRepository.class);
        RagProperties properties = new RagProperties();
        UUID officialChunk = UUID.randomUUID(), communityChunk = UUID.randomUUID();
        UUID retrievalId = UUID.randomUUID();
        when(analyzer.lexicalText("rpe")).thenReturn("rpe");
        when(analyzer.tokens("rpe")).thenReturn(List.of("rpe"));
        when(embeddings.embed("rpe")).thenReturn(new float[]{1});
        when(embeddings.name()).thenReturn("test");
        when(embeddings.spaceKey()).thenReturn("test-space");
        when(elasticsearch.search("rpe", null, properties.getRetrieval().getCandidateLimit(), RagCorpus.LIVE)).thenReturn(List.of(
                new KnowledgeModels.SearchHit(officialChunk, 1), new KnowledgeModels.SearchHit(communityChunk, .9)));
        when(vectors.search(eq("test-space"), any(), isNull(), eq(properties.getRetrieval().getCandidateLimit()), eq(RagCorpus.LIVE))).thenReturn(List.of(
                new KnowledgeModels.SearchHit(communityChunk, 1), new KnowledgeModels.SearchHit(officialChunk, .9)));
        LinkedHashMap<UUID, KnowledgeModels.ChunkContext> contexts = new LinkedHashMap<>();
        contexts.put(officialChunk, context(officialChunk, "OFFICIAL"));
        contexts.put(communityChunk, context(communityChunk, "COMMUNITY"));
        when(repository.contexts(anyList(), eq(RagCorpus.LIVE))).thenReturn(contexts);
        when(governance.saveRetrieval(eq(7L), anyString(), eq("rpe"), isNull(), eq("HYBRID_RRF"), anyList()))
                .thenReturn(retrievalId);
        HybridRetrievalService service = new HybridRetrievalService(repository, vectors, elasticsearch, embeddings, analyzer,
                properties, metrics, governance);

        var response = service.search(7L, "rpe", 2, null);

        assertThat(response.retrievalId()).isEqualTo(retrievalId);
        assertThat(response.contexts()).extracting(item -> item.citation().trustLevel())
                .containsExactly("OFFICIAL", "COMMUNITY");
        assertThat(response.contexts().getFirst().score() - response.contexts().getLast().score()).isLessThan(.02);
    }

    @Test
    void offlineProfilesChangeWeightedRrfOrderWithoutPersistingUserRetrieval() {
        KnowledgeRepository repository = mock(KnowledgeRepository.class);
        KnowledgeEmbeddingRepository vectors = mock(KnowledgeEmbeddingRepository.class);
        ElasticsearchKnowledgeIndex elasticsearch = mock(ElasticsearchKnowledgeIndex.class);
        EmbeddingProvider embeddings = mock(EmbeddingProvider.class);
        TextAnalyzer analyzer = mock(TextAnalyzer.class);
        FitPilotMetrics metrics = mock(FitPilotMetrics.class);
        RagGovernanceRepository governance = mock(RagGovernanceRepository.class);
        RagProperties properties = new RagProperties();
        properties.getRetrieval().setEvidenceGateEnabled(false);
        RagCorpus corpus = RagCorpus.evaluation();
        UUID lexicalFirst = UUID.randomUUID(), vectorFirst = UUID.randomUUID();
        when(analyzer.lexicalText("rpe")).thenReturn("rpe");
        when(analyzer.tokens(anyString())).thenReturn(List.of());
        when(embeddings.embed("rpe")).thenReturn(new float[]{1});
        when(embeddings.name()).thenReturn("test");
        when(embeddings.spaceKey()).thenReturn("test-space");
        when(elasticsearch.search("rpe", "training", 30, corpus)).thenReturn(List.of(
                new KnowledgeModels.SearchHit(lexicalFirst, 1),
                new KnowledgeModels.SearchHit(vectorFirst, .9)));
        when(vectors.search(eq("test-space"), any(), eq("training"), eq(30), eq(corpus))).thenReturn(List.of(
                new KnowledgeModels.SearchHit(vectorFirst, 1),
                new KnowledgeModels.SearchHit(lexicalFirst, .9)));
        LinkedHashMap<UUID, KnowledgeModels.ChunkContext> contexts = new LinkedHashMap<>();
        contexts.put(lexicalFirst, context(lexicalFirst, "COMMUNITY"));
        contexts.put(vectorFirst, context(vectorFirst, "COMMUNITY"));
        when(repository.contexts(anyList(), eq(corpus))).thenReturn(contexts);
        HybridRetrievalService service = new HybridRetrievalService(repository, vectors, elasticsearch, embeddings, analyzer,
                properties, metrics, governance);
        RagTuningProfile lexicalHeavy = new RagTuningProfile(
                "lexical-heavy", 2400, 700, 100, 60, 1.5, .5, "NONE");
        RagTuningProfile vectorHeavy = new RagTuningProfile(
                "vector-heavy", 2400, 700, 100, 60, .5, 1.5, "NONE");

        var lexicalResponse = service.searchOffline("rpe", 2, "training", lexicalHeavy, corpus);
        var vectorResponse = service.searchOffline("rpe", 2, "training", vectorHeavy, corpus);

        assertThat(lexicalResponse.contexts().getFirst().chunkId()).isEqualTo(lexicalFirst);
        assertThat(vectorResponse.contexts().getFirst().chunkId()).isEqualTo(vectorFirst);
        assertThat(lexicalResponse.retrievalId()).isNull();
        verifyNoInteractions(governance);
    }

    private KnowledgeModels.ChunkContext context(UUID chunkId, String trust) {
        return new KnowledgeModels.ChunkContext(chunkId, UUID.randomUUID(), UUID.randomUUID(), "RPE", "training",
                "RPE", "rpe", "rpe 指南", "https://example.org/" + trust, "CC-BY", "publisher", trust, 1, null);
    }
}
