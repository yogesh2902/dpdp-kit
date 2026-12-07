// A Supabase Edge Function: Deno server code, which dpdp-kit must never import. If it is imported,
// it marks itself and throws, so the tests notice.
(globalThis as Record<string, unknown>).__dpdpEdgeFunctionImported = true;
throw new Error("dpdp-kit imported a Supabase Edge Function");
