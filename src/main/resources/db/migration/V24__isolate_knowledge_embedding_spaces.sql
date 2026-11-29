CREATE TABLE knowledge_chunk_embedding (
    chunk_id UUID NOT NULL REFERENCES knowledge_chunk(id) ON DELETE CASCADE,
    space_key VARCHAR(100) NOT NULL,
    embedding VECTOR(384) NOT NULL,
    PRIMARY KEY (chunk_id, space_key)
);

CREATE INDEX idx_knowledge_chunk_embedding_space ON knowledge_chunk_embedding(space_key);

-- Legacy vectors have no reliable provenance. Leave their bytes for older binaries and never copy them.
