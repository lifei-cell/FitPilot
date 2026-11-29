package com.fitpilot.rag.embedding;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fitpilot.rag.config.RagProperties;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;

@Component
@ConditionalOnProperty(prefix = "fitpilot.rag.embedding", name = "provider", havingValue = "OPENAI_COMPATIBLE")
public class OpenAiCompatibleEmbeddingProvider implements EmbeddingProvider {
    private final URI endpoint;
    private final String apiKey;
    private final String model;
    private final int dimensions;
    private final Duration timeout;
    private final ObjectMapper json;
    private final HttpClient client;
    private final String spaceKey;

    public OpenAiCompatibleEmbeddingProvider(RagProperties ragProperties, ObjectMapper json) {
        var properties = ragProperties.getEmbedding();
        if (properties.getApiUrl().isBlank() || properties.getApiKey().isBlank()) {
            throw new IllegalStateException("EMBEDDING_API_URL and EMBEDDING_API_KEY are required");
        }
        this.endpoint = URI.create(properties.getApiUrl());
        this.apiKey = properties.getApiKey();
        this.model = properties.getModel();
        this.dimensions = properties.getDimensions();
        this.timeout = Duration.ofSeconds(properties.getTimeoutSeconds());
        this.json = json;
        this.client = HttpClient.newBuilder().connectTimeout(timeout).build();
        this.spaceKey = identifySpace(properties.getModelRevision());
    }

    @Override
    public float[] embed(String text) {
        try {
            byte[] body = json.writeValueAsBytes(Map.of(
                    "model", model, "input", text, "dimensions", dimensions));
            HttpRequest request = HttpRequest.newBuilder(endpoint)
                    .timeout(timeout)
                    .header("Authorization", "Bearer " + apiKey)
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofByteArray(body)).build();
            HttpResponse<String> response = client.send(request, HttpResponse.BodyHandlers.ofString());
            if (response.statusCode() / 100 != 2) {
                throw new IllegalStateException("embedding provider returned HTTP " + response.statusCode());
            }
            JsonNode values = json.readTree(response.body()).path("data").path(0).path("embedding");
            if (values.size() != dimensions) {
                throw new IllegalStateException("embedding dimension mismatch: " + values.size());
            }
            float[] result = new float[values.size()];
            for (int i = 0; i < values.size(); i++) result[i] = (float) values.get(i).asDouble();
            return result;
        } catch (InterruptedException exception) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("embedding request interrupted", exception);
        } catch (Exception exception) {
            throw new IllegalStateException("embedding request failed", exception);
        }
    }

    @Override
    public String name() { return "openai-compatible:" + model; }

    @Override
    public String spaceKey() { return spaceKey; }

    private String identifySpace(String modelRevision) {
        try {
            byte[] identity = json.writeValueAsBytes(List.of(endpoint.toString(), model, modelRevision, dimensions));
            return "openai-compatible:" + HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(identity));
        } catch (NoSuchAlgorithmException | JsonProcessingException failure) {
            throw new IllegalStateException("cannot identify embedding space", failure);
        }
    }
}
