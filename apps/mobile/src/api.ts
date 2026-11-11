import { Platform } from "react-native";
import { readApiPayload } from "./api-response";

export const API_URL = (
  process.env.EXPO_PUBLIC_API_URL ||
  (Platform.OS === "android" ? "http://10.0.2.2:8787" : "http://localhost:8787")
).replace(/\/$/, "");

export class MuseApi {
  constructor(readonly token: string) {}
  async request<T>(path: string, body?: unknown, method?: string): Promise<T> {
    const response = await fetch(`${API_URL}${path}`, {
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(body === undefined || body instanceof FormData
          ? {}
          : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
    });
    const payload = await readApiPayload<T>(response);
    return payload;
  }
  url(path: string) {
    return path.startsWith("http") ? path : `${API_URL}${path}`;
  }
}

export async function createSession(
  accessKey?: string,
): Promise<{ token: string; mode: "sample" | "live" }> {
  const response = await fetch(`${API_URL}/api/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accessKey }),
  });
  const payload = await readApiPayload<{ token: string; mode: "sample" | "live" }>(
    response,
    "Could not open your workspace.",
  );
  return payload;
}

/** Thread list over the native REST routes (the `useThreads` replacement). */
export class RestThreadListClient {
  constructor(private readonly api: MuseApi) {}
  async list(o: {
    owner?: string;
    includeArchived?: boolean;
    limit?: number;
    cursor?: string;
  }): Promise<{ threads: ThreadSummary[]; nextCursor?: string | null }> {
    const params = new URLSearchParams();
    if (o.includeArchived) params.set("includeArchived", "true");
    if (o.limit) params.set("limit", String(o.limit));
    if (o.cursor) params.set("cursor", o.cursor);
    return this.api.request<{ threads: ThreadSummary[]; nextCursor?: string | null }>(
      `/api/copilotkit/threads?${params.toString()}`,
    );
  }
  async rename(id: string, name: string) {
    await this.api.request(`/api/copilotkit/threads/${id}`, { name }, "PATCH");
  }
  async archive(id: string) {
    await this.api.request(`/api/copilotkit/threads/${id}/archive`, {}, "POST");
  }
  async restore(id: string) {
    await this.api.request(`/api/copilotkit/threads/${id}`, { archived: false }, "PATCH");
  }
}
export interface ThreadSummary {
  id: string;
  name?: string | null;
  archived?: boolean;
}
