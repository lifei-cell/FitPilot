package com.fitpilot.rag.application;

import com.fitpilot.common.exception.BusinessException;
import com.fitpilot.common.exception.ErrorCode;
import com.fitpilot.rag.domain.KnowledgeModels;
import com.fitpilot.rag.domain.RagCorpus;
import com.fitpilot.rag.domain.RagTuningProfile;
import com.fitpilot.rag.dto.RagDtos;
import com.fitpilot.rag.embedding.EmbeddingProvider;
import com.fitpilot.rag.infrastructure.KnowledgeRepository;
import com.fitpilot.rag.infrastructure.RagGovernanceRepository;
import com.fitpilot.rag.processing.DocumentParser;
import com.fitpilot.rag.processing.ParentChildChunker;
import com.fitpilot.rag.processing.TextAnalyzer;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;

@Service
@ConditionalOnProperty(prefix = "fitpilot.rag", name = "enabled", havingValue = "true", matchIfMissing = true)
public class KnowledgeIngestionService {
    private final KnowledgeRepository repository;
    private final KnowledgeIndexingService indexing;
    private final DocumentParser parser;
    private final ParentChildChunker chunker;
    private final TextAnalyzer analyzer;
    private final EmbeddingProvider embeddings;
    private final RagGovernanceRepository governance;

    public KnowledgeIngestionService(KnowledgeRepository repository, KnowledgeIndexingService indexing,
                                     DocumentParser parser, ParentChildChunker chunker, TextAnalyzer analyzer,
                                     EmbeddingProvider embeddings, RagGovernanceRepository governance) {
        this.repository = repository;
        this.indexing = indexing;
        this.parser = parser;
        this.chunker = chunker;
        this.analyzer = analyzer;
        this.embeddings = embeddings;
        this.governance = governance;
    }

    public RagDtos.DocumentView ingest(RagDtos.IngestDocumentRequest request) {
        return ingest(request, null);
    }

    /** Offline evaluations may supply an immutable chunk profile; live ingestion keeps configured defaults. */
    public RagDtos.DocumentView ingest(RagDtos.IngestDocumentRequest request, RagTuningProfile profile) {
        return ingest(request, profile, RagCorpus.LIVE);
    }

    public RagDtos.DocumentView ingest(RagDtos.IngestDocumentRequest request, RagTuningProfile profile,
                                       RagCorpus corpus) {
        validateMetadata(request.metadata());
        validateGovernance(request);
        String format = request.format().toUpperCase(Locale.ROOT);
        List<DocumentParser.ParsedSection> sections = parser.parse(format, request.title(), request.content());
        List<ParentChildChunker.ParentChunk> plan = profile == null
                ? chunker.chunk(sections) : chunker.chunk(sections, profile);
        if (plan.isEmpty()) {
            throw new BusinessException(ErrorCode.VALIDATION_ERROR, "document contains no indexable text",
                    HttpStatus.BAD_REQUEST);
        }

        UUID proposedId = UUID.randomUUID();
        List<KnowledgeModels.StoredChunk> chunks = new ArrayList<>();
        for (ParentChildChunker.ParentChunk parent : plan) {
            UUID parentId = UUID.randomUUID();
            chunks.add(new KnowledgeModels.StoredChunk(parentId, null, "PARENT", parent.ordinal(),
                    parent.heading(), parent.content(), analyzer.lexicalText(parent.content()), null));
            for (ParentChildChunker.ChildChunk child : parent.children()) {
                String searchable = KnowledgeEmbeddingService.chunkText(request.title(), parent.heading(), child.content());
                chunks.add(new KnowledgeModels.StoredChunk(UUID.randomUUID(), parentId, "CHILD",
                        child.ordinal(), parent.heading(), child.content(), analyzer.lexicalText(searchable),
                        embeddings.embed(searchable)));
            }
        }
        KnowledgeRepository.DocumentWrite write = new KnowledgeRepository.DocumentWrite(
                proposedId, request.externalId(), request.title().trim(), request.category().trim(),
                request.sourceUrl().trim(), request.sourceLicense().trim(), format, sha256(request.content()),
                request.content(), request.metadata() == null ? Map.of() : Map.copyOf(request.metadata()),
                blankToNull(request.publisher()), request.trustLevel() == null ? "COMMUNITY" : request.trustLevel(),
                request.effectiveFrom(), request.expiresAt());
        KnowledgeModels.DocumentVersion written = repository.replace(write, chunks, corpus, embeddings.spaceKey());
        indexing.indexNow(written);
        return view(written.id(), corpus);
    }

    public RagDtos.DocumentView reindex(UUID id) {
        KnowledgeModels.Document original = require(id);
        if (!indexing.reindex(new KnowledgeModels.DocumentVersion(id, original.version()))) {
            KnowledgeModels.Document document = require(id);
            throw new BusinessException(ErrorCode.KNOWLEDGE_INDEX_FAILED,
                    document.indexError() == null ? "knowledge indexing failed" : document.indexError(),
                    HttpStatus.SERVICE_UNAVAILABLE);
        }
        return view(id, RagCorpus.LIVE);
    }

    public List<RagDtos.DocumentView> list(int limit) {
        return repository.listDocuments(Math.max(1, Math.min(limit, 100))).stream()
                .map(document -> toView(document, repository.countChunks(document.id(), "PARENT"),
                        repository.countChunks(document.id(), "CHILD"))).toList();
    }

    public void delete(UUID id) {
        delete(id, RagCorpus.LIVE);
    }

    public void delete(UUID id, RagCorpus corpus) {
        if (!repository.requestDelete(id, corpus)) throw notFound();
    }

    public List<RagDtos.RevisionView> revisions(UUID id) { require(id); return governance.revisions(id); }

    public RagDtos.DocumentView restore(UUID id, int version) {
        require(id);
        RagGovernanceRepository.RevisionData revision = governance.revision(id, version);
        if (revision == null) throw notFound();
        return ingest(new RagDtos.IngestDocumentRequest(revision.externalId(), revision.title(), revision.category(),
                revision.sourceUrl(), revision.sourceLicense(), revision.format(), revision.content(), revision.metadata(),
                revision.publisher(), revision.trustLevel(), revision.effectiveFrom(), revision.expiresAt()));
    }

    public RagDtos.DeleteStatus deleteStatus(UUID id) {
        require(id);
        RagDtos.DeleteStatus status = governance.deleteStatus(id);
        if (status == null) throw notFound();
        return status;
    }

    private RagDtos.DocumentView view(UUID id, RagCorpus corpus) {
        KnowledgeModels.Document document = repository.findDocument(id, corpus).orElseThrow(this::notFound);
        return toView(document, repository.countChunks(id, "PARENT"), repository.countChunks(id, "CHILD"));
    }

    private RagDtos.DocumentView toView(KnowledgeModels.Document document, int parents, int children) {
        return new RagDtos.DocumentView(document.id(), document.externalId(), document.title(), document.category(),
                document.sourceUrl(), document.sourceLicense(), document.format(), document.indexStatus(),
                document.indexError(), document.version(), document.publisher(), document.trustLevel(),
                document.lifecycleStatus(), document.effectiveFrom(), document.expiresAt(), parents, children,
                document.updatedAt(), document.indexedAt());
    }

    private KnowledgeModels.Document require(UUID id) {
        return repository.findDocument(id, RagCorpus.LIVE).orElseThrow(this::notFound);
    }

    private BusinessException notFound() {
        return new BusinessException(ErrorCode.KNOWLEDGE_DOCUMENT_NOT_FOUND,
                "knowledge document not found", HttpStatus.NOT_FOUND);
    }

    private void validateMetadata(Map<String, String> metadata) {
        if (metadata == null) return;
        if (metadata.size() > 30 || metadata.entrySet().stream().anyMatch(entry -> entry.getKey().length() > 80
                || entry.getValue() == null || entry.getValue().length() > 500)) {
            throw new BusinessException(ErrorCode.VALIDATION_ERROR, "document metadata is too large",
                    HttpStatus.BAD_REQUEST);
        }
    }

    private void validateGovernance(RagDtos.IngestDocumentRequest request) {
        String trust = request.trustLevel() == null ? "COMMUNITY" : request.trustLevel();
        if (!"COMMUNITY".equals(trust) && (request.publisher() == null || request.publisher().isBlank())) {
            throw new BusinessException(ErrorCode.VALIDATION_ERROR,
                    "publisher is required for reviewed trust levels", HttpStatus.BAD_REQUEST);
        }
        if (request.effectiveFrom() != null && request.expiresAt() != null
                && !request.expiresAt().isAfter(request.effectiveFrom())) {
            throw new BusinessException(ErrorCode.VALIDATION_ERROR,
                    "expiresAt must be after effectiveFrom", HttpStatus.BAD_REQUEST);
        }
    }

    private String sha256(String content) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(content.getBytes(StandardCharsets.UTF_8)));
        } catch (Exception exception) {
            throw new IllegalStateException("SHA-256 unavailable", exception);
        }
    }

    private String blankToNull(String value) { return value == null || value.isBlank() ? null : value.trim(); }
}
