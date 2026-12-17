import mongoose from 'mongoose';
import { TranscriptChunkModel } from '../models/transcript-chunk.model';
import { generateEmbedding } from './embeddings.service';

export interface SearchResult {
  text: string;
  start: number;
  end: number;
  score: number;
}

/**
 * Primary search path: uses MongoDB Atlas $vectorSearch for semantic similarity.
 * Requires the `transcript_vector_index` Atlas Search index with `video` indexed as `filter`.
 */
async function vectorSearch(
  videoObjectId: mongoose.Types.ObjectId,
  queryEmbedding: number[],
  limit: number
): Promise<SearchResult[]> {
  const results = await TranscriptChunkModel.aggregate([
    {
      $vectorSearch: {
        index: 'transcript_vector_index',
        path: 'embedding',
        queryVector: queryEmbedding,
        // numCandidates should be meaningfully larger than limit —
        // it's the size of the approximate-nearest-neighbor candidate
        // pool the algorithm considers before returning the top `limit`.
        numCandidates: 100,
        limit,
        filter: { video: videoObjectId },
      },
    },
    {
      $project: {
        _id: 0,
        text: 1,
        start: 1,
        end: 1,
        // vectorSearchScore is a normalized similarity score Atlas
        // computes for you — higher means more relevant.
        score: { $meta: 'vectorSearchScore' },
      },
    },
  ]);

  return results as SearchResult[];
}

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < a.length; i++) {
    const va = a[i];
    const vb = b[i];
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }

  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

/**
 * Secondary semantic search path: computes exact cosine similarity in-process
 * using the 384-dim embeddings already stored on each TranscriptChunk document.
 * Activates automatically if Atlas $vectorSearch is unconfigured, missing the
 * `video` filter index, or still syncing newly inserted chunks.
 */
async function localVectorSearch(
  videoObjectId: mongoose.Types.ObjectId,
  queryEmbedding: number[],
  limit: number
): Promise<SearchResult[]> {
  const chunks = await TranscriptChunkModel.find(
    { video: videoObjectId },
    { _id: 0, text: 1, start: 1, end: 1, embedding: 1 }
  ).lean();

  if (chunks.length === 0) {
    console.warn(`[search] No transcript chunks found in DB for video ${videoObjectId.toHexString()}`);
    return [];
  }

  const scored: SearchResult[] = [];
  for (const chunk of chunks) {
    if (!Array.isArray(chunk.embedding) || chunk.embedding.length !== queryEmbedding.length) {
      continue;
    }
    const similarity = cosineSimilarity(queryEmbedding, chunk.embedding);
    // Normalize [-1, 1] cosine similarity to [0, 1] matching Atlas vectorSearchScore
    const score = (similarity + 1) / 2;
    scored.push({
      text: chunk.text,
      start: chunk.start,
      end: chunk.end,
      score,
    });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}

/**
 * Final fallback search path: uses case-insensitive regex matching on chunk text
 * when embeddings are unavailable.
 */
async function textFallbackSearch(
  videoObjectId: mongoose.Types.ObjectId,
  query: string,
  limit: number
): Promise<SearchResult[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];

  const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedQuery = escapeRegex(trimmed);

  let chunks = await TranscriptChunkModel.find(
    {
      video: videoObjectId,
      text: { $regex: escapedQuery, $options: 'i' },
    },
    { _id: 0, text: 1, start: 1, end: 1 }
  )
    .sort({ start: 1 })
    .limit(limit)
    .lean();

  if (chunks.length > 0) {
    return chunks.map((chunk) => {
      const matches = (chunk.text.match(new RegExp(escapedQuery, 'gi')) || []).length;
      return {
        text: chunk.text,
        start: chunk.start,
        end: chunk.end,
        score: Math.min(matches * 0.25, 1),
      };
    });
  }

  // If the full phrase did not match verbatim, match any individual query token
  const tokens = Array.from(
    new Set(
      trimmed
        .split(/\s+/)
        .map((t) => t.trim())
        .filter((t) => t.length >= 2)
    )
  );
  if (tokens.length <= 1) return [];

  const tokenPattern = tokens.map(escapeRegex).join('|');
  chunks = await TranscriptChunkModel.find(
    {
      video: videoObjectId,
      text: { $regex: tokenPattern, $options: 'i' },
    },
    { _id: 0, text: 1, start: 1, end: 1 }
  )
    .limit(50)
    .lean();

  return chunks
    .map((chunk) => {
      const lower = chunk.text.toLowerCase();
      const matchedTokens = tokens.filter((t) => lower.includes(t.toLowerCase())).length;
      return {
        text: chunk.text,
        start: chunk.start,
        end: chunk.end,
        score: matchedTokens / tokens.length,
      };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

export async function searchVideoTranscript(
  videoId: string,
  query: string,
  limit = 5
): Promise<SearchResult[]> {
  if (!mongoose.Types.ObjectId.isValid(videoId)) {
    return [];
  }

  const videoObjectId = new mongoose.Types.ObjectId(videoId);

  let queryEmbedding: number[] | null = null;
  try {
    queryEmbedding = await generateEmbedding(query);
  } catch (err: any) {
    console.warn(`[search] Query embedding generation failed (${err.message}), falling back to text search`);
  }

  if (queryEmbedding) {
    try {
      const results = await vectorSearch(videoObjectId, queryEmbedding, limit);
      // $vectorSearch can succeed but return empty results when the
      // Atlas index doesn't exist, hasn't built/synced, or the filter doesn't match.
      if (results.length > 0) {
        return results;
      }
      console.warn('[search] Atlas $vectorSearch returned empty, falling back to local cosine search');
    } catch (err: any) {
      console.warn(
        `[search] Atlas $vectorSearch failed (${err.message}), falling back to local cosine search`
      );
    }

    const localResults = await localVectorSearch(videoObjectId, queryEmbedding, limit);
    if (localResults.length > 0) {
      return localResults;
    }
  }

  return textFallbackSearch(videoObjectId, query, limit);
}