import { ApiError } from "../api/errors.js";

export interface HfModel {
  id: string;
  downloads: number;
  likes: number;
  tags: string[];
  pipelineTag: string | null;
  updatedAt: string | null;
  gated: boolean;
}

export interface HfSearchOptions {
  limit?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
}

export function hfModelUrl(id: string): string {
  return `https://huggingface.co/${id}`;
}

export function looksChatCapable(model: HfModel): boolean {
  const tags = model.tags.map((tag) => tag.toLowerCase());
  if (tags.some((tag) => tag.includes("gguf"))) return true;
  return model.pipelineTag === "text-generation";
}

export async function searchHuggingFaceModels(query: string, options: HfSearchOptions = {}): Promise<HfModel[]> {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const limit = options.limit ?? 20;
  const params = new URLSearchParams({ search: trimmed, limit: String(limit), sort: "downloads", direction: "-1" });
  const url = `${options.baseUrl ?? "https://huggingface.co"}/api/models?${params.toString()}`;
  const fetchImpl = options.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await fetchImpl(url, { signal: options.signal, headers: { Accept: "application/json" } });
  } catch (err) {
    throw new ApiError({ status: 0, type: "network_error", message: `Hugging Face search failed: ${(err as Error).message}` });
  }
  if (!res.ok) {
    throw new ApiError({ status: res.status, type: "hf_error", message: `Hugging Face search returned HTTP ${res.status}.` });
  }
  const raw = (await res.json()) as unknown;
  if (!Array.isArray(raw)) return [];
  return raw
    .map((entry) => {
      const rec = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
      const id = typeof rec.id === "string" ? rec.id : typeof rec.modelId === "string" ? rec.modelId : "";
      if (!id) return null;
      return {
        id,
        downloads: typeof rec.downloads === "number" ? rec.downloads : 0,
        likes: typeof rec.likes === "number" ? rec.likes : 0,
        tags: Array.isArray(rec.tags) ? rec.tags.filter((tag): tag is string => typeof tag === "string") : [],
        pipelineTag: typeof rec.pipeline_tag === "string" ? rec.pipeline_tag : null,
        updatedAt: typeof rec.lastModified === "string" ? rec.lastModified : null,
        gated: Boolean(rec.gated),
      } satisfies HfModel;
    })
    .filter((model): model is HfModel => model !== null);
}
