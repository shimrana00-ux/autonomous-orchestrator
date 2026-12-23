create extension if not exists vector;
create extension if not exists pgcrypto;

create table if not exists public.content_memory (
  id uuid primary key default gen_random_uuid(),
  brand text not null,
  title text not null,
  summary text not null default '',
  pillar text,
  tags text[] not null default '{}',
  source_urls jsonb not null default '[]'::jsonb,
  status text not null default 'draft' check (status in ('draft','production_accepted','published','archived')),
  published_at timestamptz,
  embedding vector(1536) not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists content_memory_embedding_hnsw
  on public.content_memory using hnsw (embedding vector_cosine_ops);
create index if not exists content_memory_brand_published
  on public.content_memory (brand, published_at desc);
create index if not exists content_memory_tags_gin
  on public.content_memory using gin (tags);

create or replace function public.search_content_memory(
  query_embedding vector(1536),
  filter_brand text,
  filter_pillar text default null,
  since_at timestamptz default null,
  match_count int default 5
)
returns table (
  id uuid, brand text, title text, summary text, pillar text,
  tags text[], status text, published_at timestamptz, similarity float
)
language sql stable
as $$
  select m.id, m.brand, m.title, m.summary, m.pillar, m.tags, m.status, m.published_at,
         1 - (m.embedding <=> query_embedding) as similarity
  from public.content_memory m
  where m.brand = filter_brand
    and m.status = 'published'
    and (filter_pillar is null or m.pillar = filter_pillar)
    and (since_at is null or m.published_at >= since_at)
  order by m.embedding <=> query_embedding
  limit greatest(1, least(match_count, 50));
$$;

-- Enable RLS. Service-role access is intended for the private server only.
alter table public.content_memory enable row level security;
