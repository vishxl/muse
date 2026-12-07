import { z } from "zod";

/**
 * Network egress policy (M4), the OpenBot filter-proxy model minus Cedar: a
 * per-owner allowlist the browser worker's proxy enforces on top of its
 * always-on blocklist (which already refuses private/loopback/cloud-metadata
 * addresses in every mode). `default` keeps today's posture unchanged.
 */
export type EgressPolicy = {
  mode: "default" | "allowlist_only";
  allowlist: string[];
};

export const DEFAULT_EGRESS_POLICY: EgressPolicy = { mode: "default", allowlist: [] };

const entrySchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    /^(\*\.)?[a-z0-9.-]+$/,
    "Use hostnames like example.com or *.example.com — no ports, paths or IPs",
  )
  .refine((entry) => !/^(\*\.)?[\d.]+$/.test(entry), {
    message: "IP addresses cannot be allowlisted",
  })
  .refine((entry) => !/^(\*\.)?(localhost|.*\.local|.*\.internal)$/.test(entry), {
    message: "Internal hosts cannot be allowlisted",
  });

export function parseEgressPolicy(raw: unknown): EgressPolicy {
  const parsed = z
    .object({
      mode: z.enum(["default", "allowlist_only"]).default("default"),
      allowlist: z.array(entrySchema).max(200).default([]),
    })
    .parse(raw);
  return { mode: parsed.mode, allowlist: [...new Set(parsed.allowlist)] };
}

/** Exact or wildcard-suffix match; `default` mode allows everything (the
 * worker's blocklist still applies separately and unconditionally). */
export function hostAllowed(policy: EgressPolicy, host: string): boolean {
  if (policy.mode !== "allowlist_only") return true;
  const target = host.toLowerCase();
  return policy.allowlist.some((entry) =>
    entry.startsWith("*.")
      ? target.endsWith(entry.slice(1)) || target === entry.slice(2)
      : target === entry,
  );
}
