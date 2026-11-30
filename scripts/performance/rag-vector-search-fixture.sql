INSERT INTO knowledge_document(id,external_id,title,category,source_url,source_license,format,content_hash,raw_content,
                               corpus_scope,lifecycle_status,effective_from,expires_at)
SELECT md5('document'||n)::uuid, 'benchmark-'||n, 'Benchmark', CASE WHEN n%5=0 THEN 'strength' ELSE 'mobility' END,
       'https://example.org', 'synthetic', 'TEXT', repeat('0',64), repeat('paragraph ',100),
       CASE WHEN n%10=1 THEN 'evaluation:00000000-0000-0000-0000-000000000001' ELSE 'live' END,
       CASE WHEN n%41=0 THEN 'REVOKED' ELSE 'ACTIVE' END,
       CASE WHEN n%43=0 THEN '2100-01-01'::timestamp END,
       CASE WHEN n%47=0 THEN '2000-01-01'::timestamp END
FROM generate_series(:first_document,:last_document) n;

INSERT INTO knowledge_chunk(id,document_id,chunk_type,ordinal,content,lexical_text,char_count)
SELECT md5('chunk'||n||':0')::uuid, md5('document'||n)::uuid, 'PARENT', 0, repeat('parent ',100), 'synthetic', 700
FROM generate_series(:first_document,:last_document) n;

INSERT INTO knowledge_chunk(id,document_id,parent_chunk_id,chunk_type,ordinal,content,lexical_text,char_count)
SELECT md5('chunk'||n||':'||slot)::uuid, md5('document'||n)::uuid, md5('chunk'||n||':0')::uuid,
       'CHILD', slot, repeat('chunk ',50), 'synthetic', 300
FROM generate_series(:first_document,:last_document) n CROSS JOIN generate_series(1,50) slot;

WITH vectors AS MATERIALIZED (
    SELECT seed,
           array_agg(CASE WHEN seed=0 THEN 0 ELSE sin(seed*0.11*dim)*cos(dim*0.13+seed) END ORDER BY dim)::vector AS v
    FROM generate_series(0,4095) seed CROSS JOIN generate_series(1,384) dim
    GROUP BY seed
)
INSERT INTO knowledge_chunk_embedding(chunk_id,space_key,embedding)
SELECT md5('chunk'||n||':'||slot)::uuid, s.space, v.v
FROM generate_series(:first_document,:last_document) n CROSS JOIN generate_series(1,50) slot
CROSS JOIN (VALUES ('model-a',0),('model-b',178),('model-c',937)) s(space,salt)
JOIN vectors v ON v.seed=(n*61+slot+s.salt)%4096;

VACUUM ANALYZE knowledge_document;
VACUUM ANALYZE knowledge_chunk;
VACUUM ANALYZE knowledge_chunk_embedding;
