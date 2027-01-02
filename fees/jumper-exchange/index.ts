import { Balances } from "@defillama/sdk";
import { Dependencies, FetchOptions, SimpleAdapter } from "../../adapters/types";
import ADDRESSES from "../../helpers/coreAssets.json";
import { fetchTransfersFromLIFIAPI, LifiDiamonds, LifiFeeCollectors, LifiTransfer } from "../../helpers/aggregators/lifi";
import { CHAIN } from "../../helpers/chains";
import { DefaultDexTokensBlacklisted } from "../../helpers/lists";
import { addTokensReceived, getETHReceived } from "../../helpers/token";
import { JumperFeeStart, JumperIntegrators } from "../lifi/feeSources";

const SwapFee = 'Swap Fees';
const BridgeFee = 'Bridge Fees';
const DirectFee = 'Direct Integration Fees';
const OndoFee = 'Ondo Fee Share';

// LI.FI API 'LIFI Fixed Fee' leg, equal to FeesForwarded per tx on EVM. Fee wallets: solana 34FKjAdVcTax2DHqV2XnbXa9J3zmyKcFuFKWbcmgxjgm,
// bitcoin bc1qn2cstnjlvhxf60j3ujeyq0h0rqc7kklap8j94g, sui 0x90efcc7705e4b7753d79ae6c7430b9cb91c40ff281bc259c82f537f60be268a6
const ApiFeeName = 'LIFI Fixed Fee';

const getDeadFrom = (chain: string) => LifiFeeCollectors[chain]?.deadFrom ?? LifiDiamonds[chain].deadFrom;
// chains that stopped before Jumper's first fee are left out
const FeeChains = Object.keys(LifiDiamonds).filter((chain) => {
  const deadFrom = getDeadFrom(chain);
  return !deadFrom || deadFrom > JumperFeeStart;
});

// The diamond's events carry a blank integrator since 2026-12-16, so Jumper's transfers come from the LI.FI API.
// One all-chain query per window, shared by both listings (li.quest: 100 req/min).
const jumperTransfers = new Map<string, Promise<LifiTransfer[]>>();
const getJumperTransfers = (start: number, end: number): Promise<LifiTransfer[]> => {
  const key = `${start}-${end}`;
  if (!jumperTransfers.has(key)) {
    if (jumperTransfers.size >= 24) jumperTransfers.delete(jumperTransfers.keys().next().value!);
    jumperTransfers.set(key, fetchTransfersFromLIFIAPI(start, end, [...JumperIntegrators]).catch((error) => {
      jumperTransfers.delete(key);
      throw error;
    }));
  }
  return jumperTransfers.get(key)!;
};

// Providers Jumper integrates directly (not through LI.FI) pay its fee to this wallet, supplied by the Jumper team, so these
// fees are not in the LI.FI API. Only transfers from the providers' own payer contracts are counted.
const DirectFeeWallet = '0xfeb7cda5629ad2ef4e55725e18385e625879fd74';
const DirectFeeStart = '2026-12-01';

// Relay pays its app fees from its solver, in USDC (https://api.relay.link/app-fees/<wallet>/claims),
// e.g. Base 0x46ae0b1a99cee0f86d04b8679445d512eb34c30b420c3d82f903d23ba0d4e9fa
const RelaySolver = '0xf70da97812cb96acdf810712aa562db8dfa3dbef';
// Velora Delta, same address on every chain it is on, e.g. Ethereum 0x879d5f76b6c3368134f0a8efe6759e690471024af4ccaf4b2a9ec73794c15a47
const VeloraDelta = '0x0000000000bbf5c5fd284e657f01bd000933c96d';
// CoW Protocol pays partner fees weekly, in the native token, from its "Solver payouts" Safe
// (https://docs.cow.fi/governance/multisigs), e.g. Ethereum 0xdecb26f2b89dbca57957fb38dff5d93fdb4d50b5637c4ea3b2cc988989bd97f3
const CowPayoutSafe = '0xa03be496e67ec29bc62f01a428683d7f9c204930';
// and, on Arbitrum and Polygon, from a Safe with the same owners (on Polygon 0xa03be496 is an unrelated Safe),
// e.g. Arbitrum 0x0640ebe82ff735ac26a9bbfd5916c23721880d9b293343e9b0502981b2c18245
const CowPayoutSafeArbitrumPolygon = '0x66331f0b9cb30d38779c786bda5a3d57d12fba50';
// Tycho Router V3, e.g. Base 0x8bfab11e3008ce50a6a13c3da55d24a0ea9ed81524351f80a36d15e4566d958f
const TychoRouterBase = '0xd374c00614f95492d816b5957e3797ce3f0c445c';
// e.g. Ethereum 0x3b5c7f22449a0db360ce408a82360181f59acceaa0b0c56e5b633e83fdd1bd21
const TychoRouterEthereum = '0xe41c726421007e133a59365432fe886a73b45126';

// Relay is a bridge, the other providers are swaps
const DirectFeePayers: Record<'swap' | 'bridge', Record<string, string[]>> = {
  bridge: { [CHAIN.BASE]: [RelaySolver] },
  swap: {
    [CHAIN.ETHEREUM]: [VeloraDelta, CowPayoutSafe, TychoRouterEthereum],
    [CHAIN.BASE]: [VeloraDelta, CowPayoutSafe, TychoRouterBase],
    [CHAIN.BSC]: [VeloraDelta, CowPayoutSafe],
    [CHAIN.ROBINHOOD]: [VeloraDelta, CowPayoutSafe],
    [CHAIN.HYPERLIQUID]: [VeloraDelta],
    [CHAIN.AVAX]: [CowPayoutSafe],
    [CHAIN.ARBITRUM]: [VeloraDelta, CowPayoutSafeArbitrumPolygon],
    [CHAIN.POLYGON]: [VeloraDelta, CowPayoutSafeArbitrumPolygon],
  },
};

// Jumper swaps and bridges the collected fees back to the same wallet through LI.FI, which can route through these same
// providers: the transactions of those transfers, on both ends, are not fees. A bridge can land in a later window than it
// was sent in, hence the one-day lookback.
const sweepTxs = new Map<string, Promise<Set<string>>>();
const getSweepTxs = (start: number, end: number): Promise<Set<string>> => {
  const key = `${start}-${end}`;
  if (!sweepTxs.has(key)) {
    if (sweepTxs.size >= 24) sweepTxs.delete(sweepTxs.keys().next().value!);
    sweepTxs.set(key, fetchTransfersFromLIFIAPI(start - 24 * 3600, end, [], undefined, DirectFeeWallet)
      .then((transfers) => new Set(transfers.flatMap((transfer) => [transfer.sending.txHash, transfer.receiving.txHash])
        .filter((hash) => hash !== undefined).map((hash) => hash.toLowerCase())))
      .catch((error) => {
        sweepTxs.delete(key);
        throw error;
      }));
  }
  return sweepTxs.get(key)!;
};

const addDirectFees = async (options: FetchOptions, category: 'swap' | 'bridge', dailyFees: Balances) => {
  const payers = DirectFeePayers[category][options.chain];
  if (!payers || options.dateString < DirectFeeStart) return;
  const sweeps = await getSweepTxs(options.startTimestamp, options.endTimestamp);
  dailyFees.add(await addTokensReceived({
    options,
    target: DirectFeeWallet,
    logFilter: (log) => payers.includes(log.from) && !sweeps.has(String(log.transactionHash).toLowerCase()),
  }), DirectFee);
  // Relay only pays in USDC, and Allium's HyperEVM tables are not available
  if (category === 'swap' && options.chain !== CHAIN.HYPERLIQUID) dailyFees.add(await getETHReceived({
    options,
    target: DirectFeeWallet,
    fromSenders: payers,
    notInTxs: [...sweeps].filter((hash) => /^0x[0-9a-f]{64}$/.test(hash)),
  }), DirectFee);
};

// Ondo pays Jumper its share of the fees on Ondo trades made through Jumper in bulk, in USDC, without a report per trade
// (confirmed by the Jumper team), so a payment is counted on the day it is received. The sender also pays addresses that
// are not Jumper's, and these Jumper wallets also receive other funds: only transfers between the two are counted.
// e.g. Arbitrum 0x2b9f33261fafd3a4ccdea21d5fee6843dcd6290bcaef9687632feae498f91047
const OndoFeeStart = '2026-10-01';
const OndoPayer = '0x5b3593e984bca50d9ed0680b90394f213e7dd9ed';
const OndoFeeWallets = [
  '0x767c98a730e584bcaa9e2f1bd6d125880cd1b8f4',
  '0xf88b8091c491a8dbdef2d4911381fa8dd8403ef9',
  '0x731cd22402e8159d109c744e2be89568a373a982',
];
const OndoFeeTokens: Record<string, string> = {
  [CHAIN.ETHEREUM]: ADDRESSES.ethereum.USDC,
  [CHAIN.ARBITRUM]: ADDRESSES.arbitrum.USDC_CIRCLE,
};

const addOndoFees = async (options: FetchOptions, dailyFees: Balances) => {
  const token = OndoFeeTokens[options.chain];
  if (!token || options.dateString < OndoFeeStart) return;
  dailyFees.add(await addTokensReceived({ options, targets: OndoFeeWallets, fromAddressFilter: OndoPayer, tokens: [token] }), OndoFee);
};

const fetch = (category: 'swap' | 'bridge') => async (options: FetchOptions) => {
  const dailyFees = options.createBalances();
  const blacklist = new Set((DefaultDexTokensBlacklisted[options.chain] ?? []).map((token) => token.toLowerCase()));
  const label = category === 'bridge' ? BridgeFee : SwapFee;
  const chainId = Number(LifiDiamonds[options.chain].chainId ?? LifiDiamonds[options.chain].id);

  for (const transfer of await getJumperTransfers(options.startTimestamp, options.endTimestamp)) {
    if (transfer.sending.chainId !== chainId) continue;
    // refunded bridges report the source chain as receiving chain
    const kind = transfer.receiving.chainId === chainId && transfer.substatus !== 'REFUNDED' ? 'swap' : 'bridge';
    if (kind !== category) continue;
    for (const fee of transfer.feeCosts ?? []) {
      let token = fee.token.address;
      if (fee.name !== ApiFeeName || blacklist.has(token.toLowerCase())) continue;
      // API native-asset ids
      if (options.chain === CHAIN.BITCOIN) {
        dailyFees.addCGToken('bitcoin', Number(fee.amount) / 1e8, label);
        continue;
      }
      if (options.chain === CHAIN.SOLANA && token === '11111111111111111111111111111111') token = ADDRESSES.solana.SOL;
      if (options.chain === CHAIN.SUI && /^0x0*2::sui::SUI$/.test(token)) token = ADDRESSES.sui.SUI;
      dailyFees.add(token, fee.amount, label);
    }
  }

  await addDirectFees(options, category, dailyFees);
  if (category === 'swap') await addOndoFees(options, dailyFees);

  return { dailyFees, dailyRevenue: dailyFees.clone(), dailyProtocolRevenue: dailyFees.clone() };
};

export const createJumperFeeAdapter = (category: 'swap' | 'bridge'): SimpleAdapter => {
  const label = category === 'bridge' ? BridgeFee : SwapFee;
  const product = category === 'bridge' ? 'bridges' : 'swaps';
  return {
  version: 2,
  pullHourly: true,
  dependencies: category === 'swap' ? [Dependencies.ALLIUM] : [],
  fetch: fetch(category),
  // chains launched after JumperFeeStart (Arc) start at their own fee collector start
  adapter: Object.fromEntries(FeeChains.map((chain) => {
    const chainStart = LifiFeeCollectors[chain]?.start;
    return [chain, { start: chainStart && chainStart > JumperFeeStart ? chainStart : JumperFeeStart, deadFrom: getDeadFrom(chain) }];
  })),
  methodology: {
    Fees: `Jumper platform fees (0-5 bps depending on the assets) paid by users on ${product}, and the fees providers integrated directly by Jumper pay to its fee wallet.`,
    Revenue: 'All fees are kept by Jumper.',
    ProtocolRevenue: 'All fees are kept by Jumper.',
  },
  breakdownMethodology: {
    Fees: {
      [label]: `Jumper platform fees on ${product}.`,
      [DirectFee]: `Fees on ${product} from providers Jumper integrates directly, counted when they reach Jumper's fee wallet, without Jumper's own transfers between chains.`,
      ...(category === 'swap' && { [OndoFee]: "Jumper's share of the fees on Ondo trades made through Jumper, paid in bulk by Ondo and counted when received." }),
    },
    Revenue: {
      [label]: `Jumper platform fees on ${product}.`,
      [DirectFee]: `Fees on ${product} from providers Jumper integrates directly, counted when they reach Jumper's fee wallet, without Jumper's own transfers between chains.`,
      ...(category === 'swap' && { [OndoFee]: "Jumper's share of the fees on Ondo trades made through Jumper, paid in bulk by Ondo and counted when received." }),
    },
    ProtocolRevenue: {
      [label]: `Jumper platform fees on ${product}.`,
      [DirectFee]: `Fees on ${product} from providers Jumper integrates directly, counted when they reach Jumper's fee wallet, without Jumper's own transfers between chains.`,
      ...(category === 'swap' && { [OndoFee]: "Jumper's share of the fees on Ondo trades made through Jumper, paid in bulk by Ondo and counted when received." }),
    },
  },
  };
};

export default createJumperFeeAdapter('swap');
