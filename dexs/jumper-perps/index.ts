import { FetchOptions, SimpleAdapter } from "../../adapters/types";
import { CHAIN } from "../../helpers/chains";
import ADDRESSES from "../../helpers/coreAssets.json";
import { fetchBuilderData } from "../../helpers/extended-exchange";
import { BuilderAddressConfig } from "../../helpers/hyperliquid";
import { fetchBuilderCodeDataV2 } from "../../helpers/hyperliquid-v2";
import { fetchLighterPartnerTrades, LIGHTER_PARTNER_FEES_LABEL, LighterAccountConfig } from "../../helpers/lighter";
import { addTokensReceived } from "../../helpers/token";

// Jumper Perps (https://jumper.exchange, https://x.com/jumperexchange): perpetual trades placed through Jumper on
// Hyperliquid (builder code), Lighter (partner account) and Extended (builder). Each venue pays Jumper a fee on top of
// its own trading fees. Since 2026-11-14 one wallet, 0x767c98a730e584bcaa9e2f1bd6d125880cd1b8f4, is the Hyperliquid
// builder and owns both Lighter partner accounts (/api/v1/accountsByL1Address: 760982 on zkLighter, 37499 on Robinhood).

// Hyperliquid builder codes. The original one (previously jumper-perps-hl and jumper-perps-hl-spot in
// factory/hyperliquid.ts, PR #9827) is still used alongside the new wallet, so both are summed; each address only
// reports its own fills.
const HL_BUILDER_ADDRESSES: BuilderAddressConfig[] = [
  "0x50d95d5823c5dc70d49599e9f120dfbbba93be56",
  { address: "0x767c98a730e584bcaa9e2f1bd6d125880cd1b8f4", start: "2026-11-14" },
];
const HL_BUILDER_FEES_LABEL = "Hyperliquid Builder Code Fees";

const EXTENDED_BUILDER_NAME = "JUMPER";
// 2.5 bps builder fee on Extended volume (rate supplied by the Jumper team): the public dashboard only reports the volume
// and Extended's own trading fees
const EXTENDED_BUILDER_FEE_RATE = 0.00025;
const EXTENDED_BUILDER_FEES_LABEL = "Extended Builder Fees";

// Ondo pays Jumper its share of the fees on Ondo perps traded through Jumper in bulk, in USDC (confirmed by the Jumper
// team). Per-trade data is only available through a private API, so a payment is counted on the day it is received. The
// sender also pays addresses that are not Jumper's, and these Jumper wallets also receive other funds: only transfers
// between the two are counted.
// e.g. Arbitrum 0x2b9f33261fafd3a4ccdea21d5fee6843dcd6290bcaef9687632feae498f91047
const ONDO_PAYER = "0x5b3593e984bca50d9ed0680b90394f213e7dd9ed";
const ONDO_FEE_WALLETS = [
  "0x767c98a730e584bcaa9e2f1bd6d125880cd1b8f4",
  "0xf88b8091c491a8dbdef2d4911381fa8dd8403ef9",
  "0x731cd22402e8159d109c744e2be89568a373a982",
];
const ONDO_FEES_LABEL = "Ondo Fee Share";

const chainConfig: Record<string, { start: string; venue: "hyperliquid" | "lighter" | "extended" | "ondo"; lighterAccounts?: LighterAccountConfig[]; usdc?: string }> = {
  [CHAIN.HYPERLIQUID]: { start: "2026-09-09", venue: "hyperliquid" },
  // zkLighter moved to the new wallet's partner account on 2026-11-14; the old one still settles the odd trade
  [CHAIN.ZK_LIGHTER]: { start: "2026-09-06", venue: "lighter", lighterAccounts: ["735353", { index: "760982", start: "2026-11-14" }] },
  [CHAIN.ROBINHOOD]: { start: "2026-09-30", venue: "lighter", lighterAccounts: ["37499"] }, // Lighter on Robinhood Chain (dexs/lighter-rh)
  [CHAIN.ARC]: { start: "2026-11-23", venue: "extended" }, // Extended runs on Arc since 2026-10-22 (dexs/extended)
  // fees only, on the chains Ondo pays on
  [CHAIN.ARBITRUM]: { start: "2026-10-01", venue: "ondo", usdc: ADDRESSES.arbitrum.USDC_CIRCLE },
  [CHAIN.ETHEREUM]: { start: "2026-10-01", venue: "ondo", usdc: ADDRESSES.ethereum.USDC },
};

const fetch = async (options: FetchOptions) => {
  const { venue, lighterAccounts, usdc } = chainConfig[options.chain];

  if (venue === "ondo") {
    const dailyFees = options.createBalances();
    dailyFees.add(await addTokensReceived({ options, targets: ONDO_FEE_WALLETS, fromAddressFilter: ONDO_PAYER, tokens: [usdc!] }), ONDO_FEES_LABEL);
    return { dailyFees, dailyRevenue: dailyFees.clone(), dailyProtocolRevenue: dailyFees.clone() };
  }

  if (venue === "extended") {
    const data = await fetchBuilderData({ options, builderNames: [EXTENDED_BUILDER_NAME], builderFeeRate: EXTENDED_BUILDER_FEE_RATE });
    const dailyFees = options.createBalances();
    dailyFees.add(data.dailyFees, EXTENDED_BUILDER_FEES_LABEL);
    return { dailyVolume: data.dailyVolume, dailyFees, dailyRevenue: dailyFees.clone(), dailyProtocolRevenue: dailyFees.clone() };
  }

  let dailyVolume, dailyFees;
  if (venue === "lighter") {
    // perps only: partnerStats would also sum the accounts' spot and prediction-market trades
    ({ dailyVolume, dailyFees } = await fetchLighterPartnerTrades(options, lighterAccounts!, "perp"));
  } else {
    const data = await fetchBuilderCodeDataV2({ options, builderAddresses: HL_BUILDER_ADDRESSES, market: "perps" });
    dailyVolume = data.dailyVolume;
    dailyFees = options.createBalances();
    dailyFees.add(data.dailyFees, HL_BUILDER_FEES_LABEL);
  }
  return { dailyVolume, dailyFees, dailyRevenue: dailyFees.clone(), dailyProtocolRevenue: dailyFees.clone() };
};

const adapter: SimpleAdapter = {
  version: 1, // the Hyperliquid indexer serves daily builder summaries
  fetch,
  adapter: chainConfig,
  doublecounted: true, // the trades are already counted in the Hyperliquid, Lighter and Extended listings
  methodology: {
    Volume: "Notional volume of perpetual trades placed through Jumper on Hyperliquid, Lighter and Extended.",
    Fees: "Builder code fees on Hyperliquid, partner fees on Lighter and builder fees on Extended (2.5 bps of volume), paid by users on perpetual trades placed through Jumper. Also Jumper's share of the fees on Ondo perps traded through Jumper, which Ondo pays in bulk, counted when received.",
    Revenue: "All builder code and partner fees on perpetual trades placed through Jumper, and its share of Ondo's fees, kept by Jumper.",
    ProtocolRevenue: "All builder code and partner fees on perpetual trades placed through Jumper, and its share of Ondo's fees, sent to Jumper.",
  },
  breakdownMethodology: {
    Fees: {
      [HL_BUILDER_FEES_LABEL]: "Builder code fees paid by users on Hyperliquid perpetual trades placed through Jumper.",
      [LIGHTER_PARTNER_FEES_LABEL]: "Partner fees paid by users on Lighter perpetual trades placed through Jumper.",
      [EXTENDED_BUILDER_FEES_LABEL]: "Builder fees paid by users on Extended perpetual trades placed through Jumper, 2.5 bps of volume.",
      [ONDO_FEES_LABEL]: "Jumper's share of the fees on Ondo perps traded through Jumper, paid in bulk by Ondo and counted when received.",
    },
    Revenue: {
      [HL_BUILDER_FEES_LABEL]: "Hyperliquid builder code fees, kept by Jumper.",
      [LIGHTER_PARTNER_FEES_LABEL]: "Lighter partner fees, kept by Jumper.",
      [EXTENDED_BUILDER_FEES_LABEL]: "Extended builder fees, kept by Jumper.",
      [ONDO_FEES_LABEL]: "Share of Ondo's fees, kept by Jumper.",
    },
    ProtocolRevenue: {
      [HL_BUILDER_FEES_LABEL]: "Hyperliquid builder code fees, sent to Jumper.",
      [LIGHTER_PARTNER_FEES_LABEL]: "Lighter partner fees, sent to Jumper.",
      [EXTENDED_BUILDER_FEES_LABEL]: "Extended builder fees, sent to Jumper.",
      [ONDO_FEES_LABEL]: "Share of Ondo's fees, sent to Jumper.",
    },
  },
};

export default adapter;
