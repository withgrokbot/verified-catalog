// Solana USDC as a second x402 `accepts` option (SVM "exact" scheme, x402 v2), next to Base USDC.
// OFF unless configured. With SOLANA_PAY unset (the default) nothing here runs and every 402 is byte-identical to 0.80.0.
//   SOLANA_PAY            "devnet" | "mainnet"; anything else = off. Mainnet enable needs owner approval.
//   SOLANA_PAY_TO         the brand Solana wallet (base58 public address). Set as a var or secret; never hardcoded here.
//                         Missing or malformed = off (fail closed). Its USDC token account must already exist.
//   SOLANA_FACILITATOR_URL optional; default PayAI (https://facilitator.payai.network, /supported lists
//                         solana:5eykt4... and solana:EtWTRA... with scheme exact).
//   SOLANA_FEE_PAYER      optional; the facilitator's fee-payer address (extra.feePayer). Default = PayAI's published fee
//                         payer for the network. A non-PayAI facilitator without SOLANA_FEE_PAYER = off.
//   SOLANA_PAY_ROUTES     optional comma list of paths that advertise the option; default the paid spot-check only.
// The buyer signs a partially-signed SPL TransferChecked; the facilitator co-signs as fee payer and broadcasts it, so
// the brand wallet needs no SOL for fees. Amount = the route's USDC price (USDC has 6 decimals on both chains).
export const SVM_NETWORKS = Object.freeze({ devnet: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", mainnet: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" });
export const SVM_USDC = Object.freeze({ devnet: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU", mainnet: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" });
export const PAYAI_URL = "https://facilitator.payai.network";
// PayAI /supported (2026-12-08): extra.feePayer per network (also listed under signers["solana:*"]).
export const PAYAI_SVM_FEE_PAYER = Object.freeze({ devnet: "2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4", mainnet: "CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww" });
export const SVM_DEFAULT_ROUTES = Object.freeze(["/v1/products/endpoint-spot-check"]);
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
export const isBase58Addr = (v) => B58.test(String(v ?? ""));
const isPayai = (u) => { try { return /(^|\.)payai\.network$/.test(new URL(u).hostname); } catch (_) { return false; } };

// The Solana config, or null when off / incomplete. Pure: reads env only.
export function solanaCfg(env = {}) {
  const mode = String(env.SOLANA_PAY || "").trim().toLowerCase();
  if (mode !== "devnet" && mode !== "mainnet") return null;
  const payTo = String(env.SOLANA_PAY_TO || "").trim();
  if (!isBase58Addr(payTo)) return null;
  const facilitator = String(env.SOLANA_FACILITATOR_URL || PAYAI_URL).trim().replace(/\/+$/, "");
  if (!/^https:\/\//.test(facilitator)) return null;
  const fpEnv = String(env.SOLANA_FEE_PAYER || "").trim();
  const feePayer = isBase58Addr(fpEnv) ? fpEnv : isPayai(facilitator) ? PAYAI_SVM_FEE_PAYER[mode] : "";
  if (!feePayer) return null;
  const routes = String(env.SOLANA_PAY_ROUTES || "").split(",").map((s) => s.trim()).filter((s) => s.startsWith("/"));
  return Object.freeze({
    mode,
    network: SVM_NETWORKS[mode],
    asset: SVM_USDC[mode],
    payTo,
    feePayer,
    facilitator,
    routes: Object.freeze(routes.length ? routes : [...SVM_DEFAULT_ROUTES]),
    label: mode === "mainnet" ? "Solana" : "Solana Devnet",
    explorerTx: (sig) => "https://explorer.solana.com/tx/" + encodeURIComponent(String(sig || "")) + (mode === "devnet" ? "?cluster=devnet" : ""),
  });
}
const pathOf = (u) => { try { return new URL(String(u)).pathname; } catch (_) { return ""; } };
// The Solana config when this resource advertises/accepts it, else null.
export function solanaFor(c, resourceUrl) {
  const s = c && typeof c.solana === "function" ? c.solana() : null;
  if (!s) return null;
  return s.routes.includes(pathOf(resourceUrl)) ? s : null;
}
// x402 v2 PaymentRequirements for the SVM exact scheme (same amount as the Base option).
export function svmRequirements(c, s) {
  return { scheme: "exact", network: s.network, amount: String(c.priceAtomic), asset: s.asset, payTo: s.payTo, maxTimeoutSeconds: 300, extra: { feePayer: s.feePayer } };
}
// Is this payload aimed at the Solana option (by its accepted network)?
export const isSvmPayload = (payload) => /^solana:/i.test(String((payload && payload.accepted && payload.accepted.network) || (payload && payload.network) || ""));
// "" when the SVM payload matches our terms exactly; otherwise a refusal reason. Strict: v2, exact, network, amount,
// asset (mint) and payTo all case-sensitive; a base64 transaction must be present. The facilitator then checks the
// transaction itself (single TransferChecked of that mint/amount to payTo's token account, fee payer not a signer of funds).
export function checkSvmPayload(payload, c, s) {
  if (!s) return `unsupported scheme or network (exact on ${c.network} only)`;
  if (Number(payload.x402Version || 1) !== 2) return "unsupported x402Version (Solana needs x402 v2)";
  const a = payload.accepted || {};
  if (a.scheme !== "exact" || a.network !== s.network) return `unsupported scheme or network (exact on ${c.network} or ${s.network} only)`;
  if (String(a.amount) !== String(c.priceAtomic)) return "amount does not match the price";
  if (String(a.payTo || "") !== s.payTo) return "payTo does not match";
  if (String(a.asset || "") !== s.asset) return `asset is not USDC on ${s.label}`;
  const tx = payload.payload && payload.payload.transaction;
  if (typeof tx !== "string" || !/^[A-Za-z0-9+/]{40,}={0,2}$/.test(tx) || tx.length > 4096) return "payload.transaction is not a base64 Solana transaction";
  return "";
}
// The route config re-pointed at the Solana option: same price, Solana network/asset/payTo, its own facilitator,
// no CDP chain (CDP is Base-only here), and no EVM nonce lookup (chain state unknown = pending, never a 402).
export function solanaView(c, s) {
  return {
    ...c,
    network: s.network,
    asset: s.asset,
    payTo: s.payTo,
    v1Network: null,
    label: s.label,
    explorer: "https://explorer.solana.com",
    facilitator: s.facilitator,
    facilitatorChain: () => [],
    chainCheck: async () => ({ unknown: true }),
    svm: s,
  };
}
