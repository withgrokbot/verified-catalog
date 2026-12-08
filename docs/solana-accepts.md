# Solana USDC accepts option

Adds Solana USDC as a second x402 v2 `accepts` entry on the paid spot-check 402, after the existing Base USDC entry.
It is **off by default**. With no `SOLANA_*` setting, every 402 is unchanged, and the Base terms (price, payTo, asset,
facilitator) do not change.

## Facilitator: PayAI

`GET https://facilitator.payai.network/supported` (checked 2026-12-08) lists x402 v2 `exact` for both Solana networks:

| network | CAIP-2 | USDC mint | `extra.feePayer` |
| --- | --- | --- | --- |
| devnet | `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` | `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU` | `2wKupLR9q6wXYppw8Gr2NvWxKBUqm4PPJKkQfoxHDBg4` |
| mainnet | `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` | `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` | `CjNFTjvBhbJJd2B5ePPMHRLx1ELZpa8dwQgGL727eKww` |

The v1 names (`solana`, `solana-devnet`) are also listed, but this option is v2 only. PayAI's published rates are
`usd: "0"` for `exact` on devnet. For mainnet `exact` (`svm_transfer`), the rate published on 2026-12-08 was
`usd: "0.00079"` per settlement. That is a facilitator cost and doesn't change our price.

The buyer signs a partial SPL `TransferChecked` transaction. PayAI co-signs as fee payer and broadcasts it, so the
brand wallet doesn't pay network fees.

## Settings

| var | meaning |
| --- | --- |
| `SOLANA_PAY` | `devnet` or `mainnet`. Anything else means off. **Mainnet enable needs owner approval.** |
| `SOLANA_PAY_TO` | The brand wallet's public base58 address (a var or a secret). If it's missing or malformed, the option is off. |
| `SOLANA_PAY_ROUTES` | Comma-separated paths. Default: `/v1/products/endpoint-spot-check`. |
| `SOLANA_FACILITATOR_URL` | Default: PayAI. A different facilitator also needs `SOLANA_FEE_PAYER`, or the option stays off. |
| `SOLANA_FEE_PAYER` | Optional override of the facilitator's fee-payer address. |

The amount is always the route's USDC price, so it matches the Base entry (USDC uses 6 decimals on both chains).

## Behaviour

- `checkPayload` accepts a Solana payload only while the option is on, and only when the network, `exact` scheme,
  amount, mint and payTo match exactly. Base58 values are compared case-sensitively, and a base64 transaction must be
  present. `verifyAndSettle` also checks that the route offers the option.
- A Solana payment always goes to the Solana facilitator (PayAI), even where `FACILITATOR_PRIMARY = "cdp"`, because
  CDP stays Base-only here.
- Idempotency: the payment is keyed by `sha256(network|mint|svm-tx|<signed transaction>)` in `settled_payments`, so
  retrying with the same header replays the original answer and is never settled twice. If the settle result is
  uncertain, the response is a 503 "payment pending". There is no EVM nonce lookup, and the Worker never sends a 402
  that would make the buyer sign again.
- The receipt's `payment_received` records the Solana network, USDC mint, the case-preserved payer, the tx signature
  and `explorer_url` (`?cluster=devnet` on devnet). `basescan_url` is null.

## Brand mainnet wallet (not created by this change)

1. Generate the keypair offline on the box, e.g. `solana-keygen new --no-bip39-passphrase -o
   /home/box/.secrets/solana-mainnet/402xagent-payto.json`. Use a `chmod 700` directory and a `600` file. Never commit,
   print or paste it. Back it up encrypted, the same way as the existing backups.
2. Use only the **public** address as `SOLANA_PAY_TO` (`wrangler secret put SOLANA_PAY_TO`). The Worker never needs
   the private key.
3. Create the wallet's USDC associated token account (ATA) for mint `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`
   before turning the option on. This costs about 0.00204 SOL of rent, paid once from a funded wallet, e.g.
   `spl-token create-account EPjF... --owner <payTo> --fee-payer <funded keypair>`. Without the ATA, PayAI refuses
   every payment with `invalid_exact_svm_recipient_ata_missing` (seen live on devnet).
4. Set `SOLANA_PAY = "mainnet"` only after owner approval. Redeploy, then confirm the spot-check 402 lists both
   entries.

## Review fixes

- **Idempotency key:** a Solana payment is keyed by the transaction's identity: the message plus the buyer's signature over it. The key doesn't change when the base64 is re-encoded (base64url, missing padding, whitespace), or when the facilitator's fee-payer signature slot differs. A re-encoded copy of a settled payment replays the stored answer and is never settled again.
- **`SOLANA_PAY_TO` / `SOLANA_FEE_PAYER`:** these must be base58 that decodes to exactly 32 bytes, otherwise the option stays off.
- **Pending payments:** the Solana on-chain transaction id is the fee payer's signature, which the buyer's copy doesn't carry. So the Worker looks up the buyer's last 25 transactions on Solana RPC (`getSignaturesForAddress`, read-only) and matches the buyer's signature and the message. `SOLANA_RPC_URL` overrides the RPC; the default is the public devnet or mainnet RPC.
  - If it finds the transaction, the payment is settled (or, if it failed on chain, refused as "nothing was charged").
  - If it doesn't find it, the payment stays 503 "pending" for up to 180 s (`SVM_PENDING_WINDOW_S`). After that, if `isBlockhashValid` says the blockhash is dead, the pending row is released. The buyer gets a retryable "payment not settled … Retry with a new payment" refusal, not a 503.
  - If the RPC errors, the payment stays pending.

## Review fixes 2

- **Well-formed transactions only.** The parser now reads the whole message (header, keys, instructions, v0 table lookups) and rejects any leftover byte, a signature count that differs from the header, and version prefixes other than legacy and v0. `checkSvmPayload` refuses such a payload before anything is settled or stored, so a payment with bytes appended can never be stored as pending and then fail to match its on-chain copy.
- **Recovery only trusts a payment that matches our terms.** Before a recheck concludes anything, the buyer's transaction must have the configured fee payer, and exactly one classic-Token `TransferChecked` (6 decimals) of the route's amount of the configured mint from the buyer's own authority to payTo's associated token account. The ATA address is derived in the Worker (PDA derivation with an ed25519 curve check, tested against real devnet token accounts). Other instructions may only be compute-budget, memo or create-ATA. Anything else leaves the row pending.
- **Paged, capped history lookup.** The buyer's history is read newest first, paged back with `before` until it is older than the pending row's created time minus 60 s. Only entries timed from there to 300 s after the row can be this payment, so a busy payer's other traffic is skipped without a fetch. Caps per retry (`SVM_RECHECK`): 4 pages of 100 signatures, 16 `getTransaction` calls (in batches of 4), 1 `isBlockhashValid`, 6 s of wall time in total, 3 s per call. At most 21 calls and 6 s; the old worst case was 27 sequential 8 s calls. Reads use `confirmed` commitment.
- **Expiry needs proof of absence.** A pending row is released as expired only if the history was read back past the row with no cap or error hit, no candidate was truncated, the 180 s window has passed, and `isBlockhashValid` is false. Otherwise it stays pending. A transaction that landed and failed on chain releases the row as "nothing was charged" in both the pending-row and the uncertain-settle paths.
