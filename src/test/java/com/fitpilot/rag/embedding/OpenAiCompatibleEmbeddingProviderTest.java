package com.fitpilot.rag.embedding;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fitpilot.rag.config.RagProperties;
import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;

class OpenAiCompatibleEmbeddingProviderTest {
    @Test
    void isolatesModelEndpointAndRevisionAtTheSameDimensionWithoutIncludingCredentials() {
        var settings = new RagProperties();
        var embedding = settings.getEmbedding();
        embedding.setApiUrl("https://first.example/v1/embeddings");
        embedding.setApiKey("test-credential");
        var json = new ObjectMapper();
        var initial = new OpenAiCompatibleEmbeddingProvider(settings, json);

        embedding.setApiKey("rotated-test-credential");
        assertThat(new OpenAiCompatibleEmbeddingProvider(settings, json).spaceKey()).isEqualTo(initial.spaceKey());
        embedding.setApiUrl("https://second.example/v1/embeddings");
        assertThat(new OpenAiCompatibleEmbeddingProvider(settings, json).spaceKey()).isNotEqualTo(initial.spaceKey());
        embedding.setApiUrl("https://first.example/v1/embeddings");
        embedding.setModelRevision("2026-11-29");
        assertThat(new OpenAiCompatibleEmbeddingProvider(settings, json).spaceKey()).isNotEqualTo(initial.spaceKey());
        embedding.setModelRevision("");
        embedding.setModel("second-model");
        assertThat(new OpenAiCompatibleEmbeddingProvider(settings, json).spaceKey()).isNotEqualTo(initial.spaceKey());
        assertThat(initial.name()).isEqualTo("openai-compatible:text-embedding-3-small");
    }
}
