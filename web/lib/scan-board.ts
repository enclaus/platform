// One-off snapshot behind /app/scan-board: Kestrel's fixed exploit search on the 100 newest contracts
// verified on Sourcify for Robinhood Chain, run once on 2026-12-09 with scripts/scan-sourcify-batch.ts.
// Contracts where no attack worked are listed in full. Contracts where an attack worked are shown
// masked (owner first): no name, no full address, no link.

export interface BoardRow {
  name: string;
  address: `0x${string}`;
  /** When Sourcify verified it, UTC, "YYYY-MM-DD HH:MM". */
  verifiedAt: string;
  compiler: string;
  /** Candidate exploits Kestrel ran; none worked. */
  tried: number;
  /** Set when the result was found wrong later and no longer counts: shown greyed with this label. */
  notCounted?: string;
}

/** A contract where an attack worked: shown masked (no name, no full address, no link), by the owner's
 *  decision (2026-12-09). Only the first three hex characters are kept here, never the full address. */
export interface MaskedRow {
  addressStart: string;
  verifiedAt: string;
  compiler: string;
  tried: number;
}

export interface WeekBoard {
  /** Heading shown on the board, e.g. "Week 1 · verified Dec 8 to 9". */
  label: string;
  scannedOn: string;
  verifiedRange: string;
  checked: number;
  counts: { noneWorked: number; attackWorked: number; multiFile: number; notSetUp: number; compileFailed: number; notCounted?: number };
  /** A dated correction shown under the week's numbers. */
  correction?: string;
  rows: BoardRow[];
  attackWorked: MaskedRow[];
}

const WEEK_1: WeekBoard = {
  label: "Week 1 · verified Dec 8 to 9",
  scannedOn: "2026-12-09",
  verifiedRange: "8 to 9 Dec 2026",
  checked: 100,
  counts: { noneWorked: 45, attackWorked: 3, multiFile: 41, notSetUp: 10, compileFailed: 1 },
  attackWorked: [
    { addressStart: "0x7F8", verifiedAt: "2026-12-09 01:49", compiler: "0.8.30", tried: 1 },
    { addressStart: "0xB6a", verifiedAt: "2026-12-09 01:49", compiler: "0.8.30", tried: 1 },
    { addressStart: "0xa7a", verifiedAt: "2026-12-09 01:48", compiler: "0.8.30", tried: 1 },
  ],
  rows: [
    { name: "CurvePumpTokenUpgradeableV3", address: "0x25419b71678F028a828f22633E98c02116209DB0", verifiedAt: "2026-12-09 05:16", compiler: "0.8.29", tried: 22 },
    { name: "CurvePumpTokenUpgradeableV2", address: "0xa11dd21488A292194Dbe7cbfb844F18F8f9E2e17", verifiedAt: "2026-12-09 05:16", compiler: "0.8.29", tried: 23 },
    { name: "Token", address: "0x739b69cbC1a5cc6e819b018c2F6F84cE95559A4a", verifiedAt: "2026-12-09 04:40", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0x95628b57A1Cd3F1AA21fbe82C9CE5c09d5ae9bDB", verifiedAt: "2026-12-09 04:26", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0xE1f8525415aA182c247f473D6aC13052245778b5", verifiedAt: "2026-12-09 04:15", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0x435f5A37773E9Fb7927892080D7940DB4A03d794", verifiedAt: "2026-12-09 03:51", compiler: "0.8.34", tried: 18 },
    { name: "SplitFactory", address: "0xac9410d8882954333019d719Ecf0059D29e9b5E5", verifiedAt: "2026-12-09 03:21", compiler: "0.8.26", tried: 18 },
    { name: "CreatorDrops", address: "0xdfD1C2daDe4d82F45b834D0303E909952763aB22", verifiedAt: "2026-12-09 03:20", compiler: "0.8.26", tried: 17 },
    { name: "Token", address: "0x91D6391BB7ecB16c457e6Ef254EC7fa6ceC029C1", verifiedAt: "2026-12-09 02:29", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0xBb2BE2382887E57B4d290f034BD3f155B1bAD6Bd", verifiedAt: "2026-12-09 01:59", compiler: "0.8.34", tried: 18 },
    { name: "Disperse", address: "0x56E96b15Fb8EC39563714252eC63646F971c128b", verifiedAt: "2026-12-09 01:54", compiler: "0.8.24", tried: 18 },
    { name: "Token", address: "0x6BD724867C6c79C946fC6885Ac704cB91C91c6fd", verifiedAt: "2026-12-09 01:51", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0xBf36f3d3373046b6e04a17311aA3aA69d17c4Bb1", verifiedAt: "2026-12-09 01:47", compiler: "0.8.39", tried: 18 },
    { name: "Token", address: "0x054492Af3E6346Fe36c07671FC56618ABE45b0cd", verifiedAt: "2026-12-09 01:42", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0xDAe624233182865A9184f3EB6a499B78eb80Cef9", verifiedAt: "2026-12-09 01:04", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0xDE00B4543E582b74e726d04583FAfd78ce3d0501", verifiedAt: "2026-12-09 00:49", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0xc9276a88b2f1B046065831DAE958A57D47d507FC", verifiedAt: "2026-12-09 00:47", compiler: "0.8.34", tried: 18 },
    { name: "TwinlatchVault", address: "0xA03589c19BCdFf1c222F53Aa31a2564FEA5F1083", verifiedAt: "2026-12-09 00:43", compiler: "0.8.28", tried: 28 },
    { name: "Token", address: "0x5c4Ffdd4162F0A785392EDa245ac81dDBc515a1e", verifiedAt: "2026-12-09 00:41", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0x3F4236Fd1D659652cCf224ff5F4D60b27bd0f2F9", verifiedAt: "2026-12-09 00:40", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0x36bA986292b215Cf69cAF62da7CD06671Cbb909D", verifiedAt: "2026-12-09 00:37", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0x156e4e3B71ACe1d49eE45f0B3729e26d7c098C04", verifiedAt: "2026-12-09 00:37", compiler: "0.8.34", tried: 18 },
    { name: "ShopBackers", address: "0x8767742F6Aad619f6995a78b367d35Fb423B7DF0", verifiedAt: "2026-12-09 00:26", compiler: "0.8.28", tried: 19 },
    { name: "Token", address: "0x78321B96564600c7ED9059B41C5Ac2F7C64EBc0e", verifiedAt: "2026-12-09 00:24", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0x6848bAE7150ee8199aBFDE0d8d2Ea19781435281", verifiedAt: "2026-12-09 00:21", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0x43adC32Ec0B09acF0b7c0B90424935693860Be54", verifiedAt: "2026-12-09 00:20", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0x1e854CA04Ab42C485866F3Ed7945Cf4b1158570F", verifiedAt: "2026-12-09 00:16", compiler: "0.8.34", tried: 18 },
    { name: "CurvePumpTokenUpgradeableV3", address: "0xb8E7Be7C46547eD78B5f11B076878B4679e14Be1", verifiedAt: "2026-12-09 00:11", compiler: "0.8.29", tried: 22 },
    { name: "CurvePumpTokenUpgradeableV2", address: "0x6B7211391622F09E53FC3e8A7f65BeBC245C8473", verifiedAt: "2026-12-09 00:11", compiler: "0.8.29", tried: 23 },
    { name: "Token", address: "0xB0B045262D0E78d338cd4855fDbF908B52eb2E7C", verifiedAt: "2026-12-09 00:08", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0x4B30E2F7893a23198eCFCc4d03AeaeB6A9822DeC", verifiedAt: "2026-12-09 00:07", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0xbA237D0d96a61468a9cBba249c17DA979c5e4266", verifiedAt: "2026-12-09 00:06", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0x95B5A0da94aAb31c15fA38819810F7C3D5d27f0C", verifiedAt: "2026-12-09 00:05", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0xD921Ff813aB94B24137A8525D2227bDB999a4D63", verifiedAt: "2026-12-09 00:03", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0xbfbbA403d264c6820AF7B771043db500Bd04B701", verifiedAt: "2026-12-08 23:58", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0x83506a87D332aE87127d2f2fE31e4f09FeEA5009", verifiedAt: "2026-12-08 23:56", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0x2afc2b582e0C0bD7aFb3624a63b54cAFB7FC625e", verifiedAt: "2026-12-08 23:51", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0xd6Ceb058447771dA3B6607A73cc4f459Da3D9674", verifiedAt: "2026-12-08 23:44", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0x10b5AE868d17Ae16e1F249edcC99C17b99cedD3A", verifiedAt: "2026-12-08 23:37", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0xa6BB107537fd29DA85f192bD79fD90D81689b521", verifiedAt: "2026-12-08 23:35", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0x1803A673007C885bf46dd4c194380163C73943c4", verifiedAt: "2026-12-08 23:31", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0x87A0cC171295b1252E47B67f4f9d2344CbE4f74c", verifiedAt: "2026-12-08 23:29", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0xe2808a10bF54B7e9f9D1d633Cff86D4bFD79eb31", verifiedAt: "2026-12-08 23:27", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0xA6f85C50759ba51659023cD31a284826210AeC44", verifiedAt: "2026-12-08 23:26", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0xe210c8D4E392Ef7719458C54a0311d2a7FebBB54", verifiedAt: "2026-12-08 23:21", compiler: "0.8.34", tried: 18 },
  ],
};

const WEEK_2: WeekBoard = {
  label: "Week 2 · verified Dec 11",
  scannedOn: "2026-12-11",
  verifiedRange: "11 Dec 2026",
  checked: 100,
  // Corrected 2026-12-22: 4 of the first 62 "none worked" rows had been scanned against another contract
  // in the same verified source (findMainPath bug, fixed in a18e4b0). Owner's decision: note only, no rescan.
  counts: { noneWorked: 58, attackWorked: 0, multiFile: 0, notSetUp: 29, compileFailed: 9, notCounted: 4 },
  correction: "Correction, 22 Dec 2026: 4 contracts first listed here as \"none worked\" (ReserveExchange, EmissionsManager, AT and GameSplitter) were scanned against a different contract from the same verified source, because of a bug in how Kestrel read sources verified across several files (11 to 22 Dec, now fixed). Those 4 results do not count. They stay in the list, marked, and were not scanned again.",
  attackWorked: [],
  rows: [
    { name: "AT", address: "0x4701BaB07F1b271De5554908f2e7131C2F8D2Ee8", verifiedAt: "2026-12-11 07:27", compiler: "0.8.28", tried: 20, notCounted: "wrong contract scanned" },
    { name: "CurvePumpTokenUpgradeableV3", address: "0x9aE280e6451903800484990FA72c011559A4E1D1", verifiedAt: "2026-12-11 07:25", compiler: "0.8.29", tried: 22 },
    { name: "CurvePumpTokenUpgradeableV2", address: "0xA3f40200690617291181dD193694918137D829ab", verifiedAt: "2026-12-11 07:25", compiler: "0.8.29", tried: 23 },
    { name: "Token", address: "0x1Bc1Fa3B5cf0DB1cacA6823Ad1DBbCcA52e2b5F7", verifiedAt: "2026-12-11 07:17", compiler: "0.8.34", tried: 18 },
    { name: "LaunchToken", address: "0xe5f0E7268c7D4FE8aA237E83c9EdC9D9dC87a6EF", verifiedAt: "2026-12-11 06:47", compiler: "0.8.39", tried: 18 },
    { name: "HOPE", address: "0x8D438b1ABa023eFbBAEA971db0C492eab744AE72", verifiedAt: "2026-12-11 06:44", compiler: "0.8.38", tried: 18 },
    { name: "Token", address: "0xAd22BEbd7D13d7D7b065e52e55b8Fa75f44B4b7D", verifiedAt: "2026-12-11 06:39", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0xf32a78726504f4207f1f3AcB38f30C5d8008FDCD", verifiedAt: "2026-12-11 06:18", compiler: "0.8.34", tried: 18 },
    { name: "RolesAuthority", address: "0x032a22958EE9277eCce675E04e8302B85224a1B0", verifiedAt: "2026-12-11 06:16", compiler: "0.8.35", tried: 19 },
    { name: "Token", address: "0x1f10eDDC8258aDfBAd9084454D3A0bE9c0d78f1b", verifiedAt: "2026-12-11 06:08", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0x7130f86ABA443c4EBD2d0565E6E20E0772b98c23", verifiedAt: "2026-12-11 05:51", compiler: "0.8.34", tried: 18 },
    { name: "CurvePumpTokenUpgradeableV3", address: "0x82cAC90d41ffeE0d4EE8a833C7512808686746Ef", verifiedAt: "2026-12-11 05:47", compiler: "0.8.29", tried: 22 },
    { name: "CurvePumpTokenUpgradeableV2", address: "0xA40b7343CC52A482E7284D3Ff1377ff1bdEA1B38", verifiedAt: "2026-12-11 05:46", compiler: "0.8.29", tried: 23 },
    { name: "Token", address: "0x73937341f852f1BE74E5B8B8eC61cFD8cA8BB541", verifiedAt: "2026-12-11 05:40", compiler: "0.8.34", tried: 18 },
    { name: "Timberton", address: "0x7EBa7878DaF3F79A75172db261eD78fa61B590c4", verifiedAt: "2026-12-11 05:32", compiler: "0.8.37", tried: 25 },
    { name: "PositionLock", address: "0x6aE9346F2Cb848d23532F860D3cDabe1E77B1964", verifiedAt: "2026-12-11 05:22", compiler: "0.8.28", tried: 37 },
    { name: "TokenLock", address: "0x7Be4016a97344197314963Ce94885B91eB3A27Fb", verifiedAt: "2026-12-11 05:21", compiler: "0.8.28", tried: 31 },
    { name: "CurvePumpTokenUpgradeableV3", address: "0x52bDAd93370BCbCA97833aCAE0Da39029147F4D9", verifiedAt: "2026-12-11 05:15", compiler: "0.8.29", tried: 22 },
    { name: "CurvePumpTokenUpgradeableV2", address: "0xd83CDB104C773CBf55d220DD569947fcae714BC3", verifiedAt: "2026-12-11 05:15", compiler: "0.8.29", tried: 23 },
    { name: "PoolPositionManager", address: "0xaB503CEa0bC7308C0F346f5f7F05ea5A71259ff5", verifiedAt: "2026-12-11 05:12", compiler: "0.8.39", tried: 37 },
    { name: "Token", address: "0x12fa1ee2734977aa2C423ae9A139fAdF8fdBb191", verifiedAt: "2026-12-11 05:05", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0x19730EDc52239D01Df3457A4AC0b546255c171a9", verifiedAt: "2026-12-11 04:41", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0x02C54FC1Ee59a81237956266177b688b5453Bf73", verifiedAt: "2026-12-11 04:37", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0x27c6024bcf1464bE9e1D8A9eCeAD48042f44D1B7", verifiedAt: "2026-12-11 04:31", compiler: "0.8.34", tried: 18 },
    { name: "ShopToken", address: "0xE0da210A5b2EBb6Ff5711992Cb3a99a28a6A9624", verifiedAt: "2026-12-11 04:23", compiler: "0.8.26", tried: 20 },
    { name: "SExecutor", address: "0x65E345E143644b1c76F69B85EaF9D8EDf749f8A9", verifiedAt: "2026-12-11 04:16", compiler: "0.8.37", tried: 29 },
    { name: "SVault", address: "0xB443e2FA426B2Cc805b35097E856Ce55Fe452646", verifiedAt: "2026-12-11 04:16", compiler: "0.8.37", tried: 30 },
    { name: "SExecutor", address: "0xa62e671AB2f53E6A601A035f4C645B518777e5A8", verifiedAt: "2026-12-11 04:15", compiler: "0.8.37", tried: 29 },
    { name: "SVault", address: "0xfEFeE26ea96F058707eA82f4F0a008bA4cec6A59", verifiedAt: "2026-12-11 04:15", compiler: "0.8.37", tried: 30 },
    { name: "Token", address: "0xE1527EaF0d32E1C4a83019Fd9c0Bc6E222C82BEb", verifiedAt: "2026-12-11 03:59", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0x9e5A576356b8E77DE85787f31904cDE4EdFe88bC", verifiedAt: "2026-12-11 03:59", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0xAdF891F4dC5D8A7c35Ea261735e9603b6ca9897e", verifiedAt: "2026-12-11 03:52", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0xaEE5badC22fa674EB81ea6091EB04E4E83659E33", verifiedAt: "2026-12-11 03:51", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0xb2fc330d13100bF0aEc355A3047fBFDC544CD866", verifiedAt: "2026-12-11 03:46", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0x8380b32A2266Df6b0E32918cd9503567114f722f", verifiedAt: "2026-12-11 03:42", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0xe1950Ce65Ef1EaB85490683F0C5f9d94B4F2ACfC", verifiedAt: "2026-12-11 03:41", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0x2DDb799890872e90ef00D7EB631C05AB32E53Be7", verifiedAt: "2026-12-11 03:40", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0xA83De8A327441eB0F8dfC80441Eed08051154ff6", verifiedAt: "2026-12-11 03:39", compiler: "0.8.34", tried: 18 },
    { name: "UniswapV3Adapter", address: "0x74D6EFbd6212004e9CaCC81127cCc196EEb3b586", verifiedAt: "2026-12-11 02:45", compiler: "0.8.26", tried: 28 },
    { name: "DecisionRegistry", address: "0xa7d1Ae16FEDDEE2f6a1Ba4d7f450dE259Fa5D243", verifiedAt: "2026-12-11 02:45", compiler: "0.8.26", tried: 17 },
    { name: "GuardrailController", address: "0x65cc7dd32Cd13075ABAbE6103A388d09b70389ae", verifiedAt: "2026-12-11 02:45", compiler: "0.8.26", tried: 33 },
    { name: "SVault", address: "0x6bEE08ea867894b188780Ada6F4427185E712Bd5", verifiedAt: "2026-12-11 02:44", compiler: "0.8.37", tried: 30 },
    { name: "Token", address: "0xA99d5b6d2536A4fbe325CD123a493Ea3E88cDA40", verifiedAt: "2026-12-11 02:41", compiler: "0.8.34", tried: 18 },
    { name: "SExecutor", address: "0x9A2F8B60482fbE2d2b129b40ED51db8aA08B3Ef2", verifiedAt: "2026-12-11 02:41", compiler: "0.8.37", tried: 29 },
    { name: "GameSplitter", address: "0xCE59DA198B5F51bea36B78341B9cF9be9D1e929D", verifiedAt: "2026-12-11 02:30", compiler: "0.8.28", tried: 29, notCounted: "wrong contract scanned" },
    { name: "Token", address: "0x71BDb63a4fD5adb0f3aFddA4b864dAf136bE38fe", verifiedAt: "2026-12-11 02:27", compiler: "0.8.34", tried: 18 },
    { name: "OfferLimitEnforcer", address: "0xB2b6cfDECE08b3484671D949faaD3dB73fccEc39", verifiedAt: "2026-12-11 02:24", compiler: "0.8.28", tried: 18 },
    { name: "AurenixNFT", address: "0x8909Ca859cBFDB89664B02B611Ad9F3Ab3515E13", verifiedAt: "2026-12-11 02:08", compiler: "0.8.30", tried: 23 },
    { name: "PrizePot", address: "0x084016A49CB587Ae06ec11D5682609c542E44662", verifiedAt: "2026-12-11 02:00", compiler: "0.8.28", tried: 20 },
    { name: "LaunchToken", address: "0xB8AF72572BDf2C660207047c8E91a0308CdFa759", verifiedAt: "2026-12-11 01:46", compiler: "0.8.35", tried: 20 },
    { name: "Token", address: "0x23e435D66faCB7535ac7DeA45a3dB154f36b8777", verifiedAt: "2026-12-11 01:38", compiler: "0.8.34", tried: 18 },
    { name: "JunkieRegistry", address: "0x07b5e9A9c673b53FF2E5EF9E605786C10897f483", verifiedAt: "2026-12-11 01:38", compiler: "0.8.24", tried: 40 },
    { name: "EmissionsManager", address: "0x14Bb4C27Fc156c20669BB8E3864FB180aD2cf8e2", verifiedAt: "2026-12-11 01:37", compiler: "0.8.24", tried: 40, notCounted: "wrong contract scanned" },
    { name: "Token", address: "0xAC44CbE09A117E7A9012efA765A991f51E5c271d", verifiedAt: "2026-12-11 01:37", compiler: "0.8.34", tried: 18 },
    { name: "PoolSeed", address: "0xFf4F468100690B047ab4583aff60593F52E6d005", verifiedAt: "2026-12-11 01:30", compiler: "0.8.28", tried: 28 },
    { name: "Deepener", address: "0x8a410f7932A2d0b85066447BC9E9c08c84BB9789", verifiedAt: "2026-12-11 01:00", compiler: "0.8.28", tried: 28 },
    { name: "Token", address: "0xf141a2ff164B551CbbeBEb4D202775e33ccE1c3F", verifiedAt: "2026-12-11 00:59", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0xFe9257Aa66fac5f961a177122CB7aD49AB579533", verifiedAt: "2026-12-11 00:59", compiler: "0.8.34", tried: 18 },
    { name: "Token", address: "0xf428A1c4b5c266c4D47a3bc9412a1b9C1f841345", verifiedAt: "2026-12-11 00:57", compiler: "0.8.34", tried: 18 },
    { name: "GoshenTill", address: "0xEC4d4b962D0455684780f2C350f4D37690957Fa0", verifiedAt: "2026-12-11 00:30", compiler: "0.8.28", tried: 16 },
    { name: "ReserveExchange", address: "0x100a8dE78A09ABe94a570959F9a8F8435cD945E0", verifiedAt: "2026-12-11 00:03", compiler: "0.8.28", tried: 23, notCounted: "wrong contract scanned" },
    { name: "GM", address: "0x6caF5d1f2a89070bdF9E1D6801B5BB4603f6a1A5", verifiedAt: "2026-12-11 00:02", compiler: "0.8.34", tried: 16 },
  ],
};

/** Newest week first. */
export const WEEKS: WeekBoard[] = [WEEK_2, WEEK_1];
