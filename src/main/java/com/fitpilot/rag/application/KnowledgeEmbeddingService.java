package com.fitpilot.rag.application;

import com.fitpilot.common.exception.BusinessException;
import com.fitpilot.common.exception.ErrorCode;
import com.fitpilot.rag.domain.KnowledgeModels.DocumentVersion;
import com.fitpilot.rag.domain.RagCorpus;
import com.fitpilot.rag.dto.RagDtos.BatchEmbeddingView;
import com.fitpilot.rag.dto.RagDtos.DocumentEmbeddingView;
import com.fitpilot.rag.dto.RagDtos.EmbeddingFailure;
import com.fitpilot.rag.embedding.EmbeddingProvider;
import com.fitpilot.rag.infrastructure.KnowledgeEmbeddingRepository;
import com.fitpilot.rag.infrastructure.KnowledgeEmbeddingRepository.ChunkVector;
import com.fitpilot.rag.infrastructure.KnowledgeRepository;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;

import java.util.ArrayList;
import java.util.List;
import java.util.UUID;

@Service
@ConditionalOnProperty(prefix = "fitpilot.rag", name = "enabled", havingValue = "true", matchIfMissing = true)
public class KnowledgeEmbeddingService {
    private final KnowledgeRepository documents;
    private final KnowledgeEmbeddingRepository vectors;
    private final EmbeddingProvider provider;

    public KnowledgeEmbeddingService(KnowledgeRepository documents, KnowledgeEmbeddingRepository vectors,
                                     EmbeddingProvider provider) {
        this.documents = documents;
        this.vectors = vectors;
        this.provider = provider;
    }

    public DocumentEmbeddingView refresh(UUID id) {
        var document = documents.findDocument(id, RagCorpus.LIVE).orElseThrow(() -> new BusinessException(
                ErrorCode.KNOWLEDGE_DOCUMENT_NOT_FOUND, "knowledge document not found", HttpStatus.NOT_FOUND));
        if (!"ACTIVE".equals(document.lifecycleStatus())) {
            throw new BusinessException(ErrorCode.VALIDATION_ERROR, "only active documents can be embedded", HttpStatus.BAD_REQUEST);
        }
        var version = new DocumentVersion(id, document.version());
        String spaceKey = provider.spaceKey();
        List<ChunkVector> pending = vectors.missing(version, spaceKey, RagCorpus.LIVE).stream()
                .map(chunk -> new ChunkVector(chunk.chunkId(), provider.embed(chunkText(chunk.title(), chunk.heading(), chunk.content()))))
                .toList();
        int inserted = vectors.storeIfCurrent(version, spaceKey, RagCorpus.LIVE, pending).orElseThrow(() ->
                new BusinessException(ErrorCode.CONCURRENT_MODIFICATION, "knowledge document changed during embedding", HttpStatus.CONFLICT));
        return new DocumentEmbeddingView(id, version.version(), spaceKey, inserted);
    }

    /** Refills the current model space for a bounded batch of active documents. */
    public BatchEmbeddingView refreshAll(int limit) {
        String spaceKey = provider.spaceKey();
        List<DocumentVersion> pending = documents.documentsMissingEmbeddings(spaceKey, RagCorpus.LIVE, limit);
        int processed = 0;
        int written = 0;
        List<EmbeddingFailure> failures = new ArrayList<>();
        for (DocumentVersion document : pending) {
            try {
                DocumentEmbeddingView result = refresh(document.id());
                processed++;
                written += result.writtenChunks();
            } catch (RuntimeException failure) {
                failures.add(new EmbeddingFailure(document.id(),
                        failure.getMessage() == null ? failure.getClass().getSimpleName() : failure.getMessage()));
            }
        }
        long remaining = documents.countDocumentsMissingEmbeddings(spaceKey, RagCorpus.LIVE);
        return new BatchEmbeddingView(spaceKey, limit, processed, written, failures.size(), remaining,
                List.copyOf(failures));
    }

    static String chunkText(String title, String heading, String content) {
        return title.trim() + " " + (heading == null ? "" : heading) + " " + content;
    }
}
