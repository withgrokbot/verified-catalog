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
