# UNIX quantum accounts and Quantum Perps

![A signature of 3,309 bytes, a public key of 1,952 bytes and the 32 bytes that were signed go into X Layer's ML-DSA-65 check, and the answer is valid](docs/check.jpg)

A quantum account is an X Layer account that only post-quantum keys can open. X Layer checks every signature itself, with the two checks it has had since 23 December 2026. On [unixlayer.fun](https://unixlayer.fun), a launchpad on X Layer, one such account does everything: launch a coin, buy, sell, place orders that wait, claim fees, receive dividends, also for the coins that were there before.

**Quantum Perps** is a paper trading tournament that only post-quantum accounts can join. Orders are signed with ML-DSA-65 and filled at once, and every finished position is worked out by a contract, after X Layer has checked the signatures of its trader.

The plates above are the real bytes of [the transaction](https://www.oklink.com/x-layer/tx/0x18b2a26a0ec31e0d6e8eee380251496e0de5536509822819a5058189c07746bf) in which an account was created and joined the tournament. One hole is one byte.

Why now: an ordinary address shows its public key to everybody with its first transaction. No quantum computer that could work out the private key from it exists today, but what is shown cannot be taken back.

## Check it in a minute

With Node 22.18 or later:

```bash
git clone https://github.com/UNIXLAYER/quantum && cd quantum && npm ci

# an account is created and joins the tournament with one ML-DSA-65 signature
npm run verify -- 0x18b2a26a0ec31e0d6e8eee380251496e0de5536509822819a5058189c07746bf

# a finished position: the trader's signatures under order and close, and the payout worked out once more
npm run verify -- 0x8ad7be3d0bfec0aab3462b59aeb8819dc1582d9e1652ae3f925bb714665ca3a0

# the leaderboard, read from the contract
npm run ranking
```

None of this asks a server of ours. The commands read X Layer from a public endpoint and ask both X Layer's SDK and X Layer itself about every signature, once as it is and once with one bit changed.

## What is different about it

- **One account for everything.** The keys guard the coins, the trades, the orders and the creator's fees, not a single document or a single vault.
- **No elliptic curve key has any power over it.** That includes recovery. There is no owner, no admin, no guardian and no upgrade.
- **Two keys that rest on different mathematics.** The daily key is ML-DSA-65 (lattices), the recovery key is SLH-DSA-SHA2-128s (hash functions alone). If one of the two should ever fall, the other still stands.
- **Orders that wait, signed post-quantum.** Limit, stop, take profit and stop as a pair, and buys on a schedule. They are signed once and carried out later, exactly as signed or not at all.
- **Nicer to use than an ordinary wallet.** Unlock once with a passkey or a password, then trade without popups and without paying gas.
- **It shows where everybody else stands.** The exposure page says for any address since when its public key has been public. Wallets that were upgraded in place and the accounts made by X Layer's own factory are recognised from the network's contracts and count as post-quantum too, on coin pages as well. The page also shows the PQSBT token that some of them hold.

## How it works

```mermaid
sequenceDiagram
    participant B as Browser with the daily key
    participant C as Courier, pays the gas
    participant A as Quantum account
    participant X as X Layer's ML-DSA-65 check
    B->>C: a batch of calls, signed with 3,309 bytes
    C->>A: carries it to X Layer
    A->>X: public key, digest, signature
    X-->>A: valid
    A->>A: crosses off the nonce, carries out the calls
    Note over B,X: With one bit changed on the way, X Layer refuses and nothing moves
```

**The keys.** 24 words (256 bits) give both keys. The daily key follows the derivation that OKX Wallet uses for its own ML-DSA-65 keys, `m/44'/60'/35699'/0'/index'`, so the same words give the same key there. The device keeps only the seed of the daily key, encrypted with AES-256-GCM under a passkey (PRF) or a password (PBKDF2, 1,000,000 rounds). The recovery key exists on paper and is worked out for the seconds in which it signs.

**The account.** A small proxy (ERC-1167) made with CREATE2. Its address follows from the hashes of the first two public keys, so it is known, and can receive, before the account exists. The first signed action creates it. The contract stores only `keccak256` of each public key.

**What is signed.** An EIP-712 digest over the whole batch of calls:

```
Execute(Call[] calls,uint256 nonce,uint256 deadline,address courier,uint256 epoch)
Call(address target,uint256 value,bytes data)
domain: name "UNIX Quantum Account", version "1", chainId, verifyingContract = the account
```

**Nonces and epochs.** Nonces are drawn at random, so orders can wait next to what happens now. Each key has its own nonces and its own epoch. A new epoch voids everything that key signed before, and every change of a key starts new ones.

**The courier.** A service with one ordinary wallet and a little OKB in it. It delivers signed batches and pays the gas. It has no say: change one bit and the account refuses the batch. If the courier is away, any other wallet can deliver the same signature.

**Orders.** A batch whose first call is a condition: the coin's price in Uniswap v4 is at or beyond a limit, or a moment has come. The swap in the same batch carries its worst acceptable price. An order names the courier that may deliver it, because whoever delivers an order also picks the moment, and could make one. The courier keeps orders private until they are carried out, and shows them only to whoever signs for them. A cancelled order is void on X Layer itself.

**Pairs.** Take profit and stop are signed under one nonce. X Layer lets the first one through and refuses the other, without anybody watching over it.

**A lost or stolen device.** The recovery key puts a new daily key in place at once.

**Lost paper.** The daily key can ask for the two keys of new words. They take over after seven days, and until then the present keys can stop it.

**Handing on creator fees.** Only the recovery key can do it, so a stolen device does not cost a creator the income of a coin.

## Quantum Perps

Paper dollars, real prices, and results that nobody has to take on trust. Markets are BTC, ETH and OKB at 500x to 1000x, and $UNIX at 2x to 10x with small positions. Everybody starts with 1,000 UNSDT, which is worth nothing and cannot be sent.

**Only post-quantum accounts can join.** `join` looks it up on X Layer: a quantum account from the factory here, or an address that X Layer itself upgraded. An ordinary address is refused. On the site an upgraded wallet enters as it is: it sends `join` itself, pays its own gas, and gets a trading key that the browser draws at random.

**A key that can only trade.** Joining puts a second ML-DSA-65 key on record. It signs orders and closes without a prompt, so nobody has to unlock anything while a price moves, and it has no power over the account. The key follows from the daily key, so it is there again on every device.

**Filled at once, worked out on X Layer.** The perps service, called the desk, fills an order off chain about half a second after it was signed. Once the position is finished, the desk hands it to `QuantumPerps`, and the contract

1. has X Layer check the trader's signature under the order, and under the close if the trader closed it
2. checks the worst entry price the trader agreed to, that a market order was filled and a close carried out within a minute of its signature, and that the key was in charge at that moment
3. works out the payout from the prices with its own arithmetic, and keeps balance and net PnL

```mermaid
sequenceDiagram
    participant T as Trader with the trading key
    participant D as Desk, a quantum account
    participant P as QuantumPerps on X Layer
    participant X as X Layer's ML-DSA-65 check
    T->>D: an order, signed
    D-->>T: filled at the live price, about half a second later
    T->>D: a close, signed as well
    D->>P: order, close and prices, under the desk's own signature
    P->>X: both signatures of the trader
    X-->>P: valid
    P->>P: works out the payout, keeps balance and net PnL
```

The leaderboard is therefore not a table on our server. `entrantsFrom` gives it to anybody, `npm run ranking` prints it, and the site links every finished position to a page that reads it back from X Layer.

**The desk is a quantum account too.** Its post-quantum signature is under every price. It cannot trade for anybody, change an order, or write a result that its prices do not give. One transaction can settle thirteen positions and have 27 ML-DSA-65 signatures checked.

**No way to change the rules.** The season's start, its end and the desk are fixed when the contract is created. There is no owner. What is open at the end gets a price from the ten minutes after it, and two days later no result is taken any more, so the ranking is final. Another season is another contract.

## What it uses of X Layer

| Part | Address | Used for |
| --- | --- | --- |
| ML-DSA-65 check | `0x786c617965720000000000000000000000000100` | every action signed with the daily key, every order and every close in Quantum Perps |
| SLH-DSA-SHA2-128s check | `0x786c617965720000000000000000000000000101` | every action signed with the recovery key |
| EoaPolicy | `0x97cfa1f04861fec1d3093caae908261fbe4e61ae` | recognising addresses that gave up their old key, on the site and at the door of Quantum Perps |
| X Layer's own account factory and its register | `0x44bcf038bd03138df5bf3c04a668eb750493753e`, `0x21061783e45483fdbffe3a59793a19605a38897d` | recognising the network's post-quantum accounts and showing the hash of the key that opens them |
| PQSBT, two tokens of that name | `0xb6cfcef7bfa347e9976d2a22eec6b8e48002db04`, `0xca8dc945efa666a52159daa9e2c3145f8979806f` | shown on the exposure page for the addresses that hold one |
| Network switches | `0x786C617965720000000000000000000000000000` | the scripts here read whether both checks are switched on |
| X Layer's SDK `xlayer-pqc` 0.1.0 | [okx/xlayer-sdk](https://github.com/okx/xlayer-sdk/tree/main/pqc) | keys, signatures and local checks, in the browser, the courier and the scripts |

The SDK is not on npm, so an unchanged copy lies in `kit/vendor/xlayer-pqc`, taken from commit `31161954c8c279276aecb7c260dc286ca70750cb`. Its `package.json` says "MIT OR Apache-2.0"; the repository has no licence file.

## The contracts

| Contract | Address on X Layer (chain 196) | What it is |
| --- | --- | --- |
| `QuantumFactory` | [`0x9112e7AF50bf13f8B97c0B2bB5B6522FcB84BEa5`](https://www.oklink.com/x-layer/address/0x9112e7AF50bf13f8B97c0B2bB5B6522FcB84BEa5) | creates accounts and numbers them |
| `QuantumAccount` | [`0x92A3Bf1346c5a5e34a47877479Fe58957a4a19f8`](https://www.oklink.com/x-layer/address/0x92A3Bf1346c5a5e34a47877479Fe58957a4a19f8) | the code every account runs |
| `SlhDsaVerifier` | [`0xEd2d60b3ad64589068cF530c931C6879216999cf`](https://www.oklink.com/x-layer/address/0xEd2d60b3ad64589068cF530c931C6879216999cf) | checks the recovery key with SHA-256 alone, should the network's check be switched off |
| `OrderConditions` | [`0xaA5f6eC8b991cb766052D640F077322317E89606`](https://www.oklink.com/x-layer/address/0xaA5f6eC8b991cb766052D640F077322317E89606) | the conditions that orders start with |
| `QuantumPerps` | [`0xf6BBC3206E58Ff947D93D02bec19778cF358DeA4`](https://www.oklink.com/x-layer/address/0xf6BBC3206E58Ff947D93D02bec19778cF358DeA4) | the season: who joined, their trading keys, every result, balances and net PnL |

Solidity 0.8.35, optimizer with 10,000 runs through IR, for Cancun. The addresses also stand in `deployments/196.json`. Their source is verified on OKLink and, as an exact match, on [Sourcify](https://repo.sourcify.dev/196/0xf6BBC3206E58Ff947D93D02bec19778cF358DeA4). `npm run sources -- <folder>` compares it with what runs on X Layer. The season runs until 6 January 2027, 23:59:59 UTC+7, and nobody can move that.

## Check it yourself

You need Node 22.18 or later and [Foundry](https://getfoundry.sh).

```bash
npm ci
npm run test:contracts   # the contracts, also against the live UNIX and Uniswap contracts on a fork of X Layer
npm test                 # keys, signatures and the courier on a local copy of X Layer
npm run test:network     # asks the real X Layer, nothing is sent
```

Any transaction of a quantum account can be taken apart from the outside. The script reads it from a public X Layer endpoint, works out again what was signed, and asks both X Layer's SDK and X Layer itself about the signature, once as it is and once with one bit changed:

```bash
npm run verify -- 0x<transaction>
npm run verify -- --account 0x<account>
```

For a transaction of the desk it also takes every position in it apart: both signatures of its trader, and the payout worked out once more.

It ends with exit code 1 if anything does not hold. `npm run ranking` reads the season from the contract: every account, its finished positions, net PnL and balance, with all six decimals. `npm run deploy` and `npm run season -- --end <time>` rehearse the deployments on the state X Layer has at that moment and send nothing.

On the site:

1. Open [Quantum](https://unixlayer.fun/quantum), create an account, write down the 24 words, lock it with a passkey or a password
2. Send it a little OKB, then launch a coin or buy one. No popup, no gas
3. Follow "Receipt": the signature is there byte by byte. Touch one to change a bit, and X Layer is asked again
4. On a coin page choose Limit, Stop, TP/SL or DCA, and find the order under Quantum
5. Under Keys, put a new daily key in place with the 24 words. The address stays the same
6. Open [Exposure](https://unixlayer.fun/exposure) and look up any address
7. Open the [tournament](https://unixlayer.fun/perps/tournament), register, claim 1,000 UNSDT, trade, and follow the "X Layer" mark beside a finished position

To run all of it on your own computer, `npm run local` starts a copy of X Layer with the contracts on it, a season and the courier. The copy reads from a public node, and `FORK_RPC=<url>` picks another one. A copy cannot run X Layer's checks, so there a stand-in says yes only to what the SDK has checked first.

## What it costs

Measured on 31 December 2026 by simulation on the live state of X Layer, at the network's gas price of 0.02 gwei:

| | Gas | OKB |
| --- | --- | --- |
| Deploying the account contracts | 2,765,556 | 0.0000553 |
| Opening a season, with the desk's account | 2,888,991 | 0.0000578 |
| Creating an account and making a payment | 307,177 | 0.0000061 |
| Creating an account and launching a coin | 1,312,390 | 0.0000262 |
| Creating an account and joining the season | 901,199 | 0.0000180 |
| Settling one position | 512,770 | 0.0000103 |
| Settling thirteen positions at once, 27 signatures | 3,795,790 | 0.0000759 |
| Claiming creator fees | 340,513 | 0.0000068 |
| Handing on fee rights with the recovery key | 345,440 | 0.0000069 |
| The recovery key's check as a contract, without the network's | 1,056,469 | 0.0000211 |

UNIX pays the courier's gas. A trade costs it less than a tenth of a cent, and trades from quantum accounts pay the same trading tax as all others, of which UNIX keeps its usual share. The courier has a budget per caller and per day, so nobody can empty it.

## What was built when

Built during the event, from 30 December 2026: everything in this repository, the perps market with its tournament, and the pages for both on the site, which are Quantum, Keys, Receipt, Exposure, moving a wallet in, the order types on coin pages, and everything under Perps.

There before: the launchpad itself, with its contracts, its site and its market feed, live on X Layer since 27 December 2026.

## Limits, plainly

**What a thief can do**

- With the **daily key**: spend what is in the account, and set token approvals that outlive the key. After replacing a stolen key, look for approvals you did not give and take them back. A thief cannot hand on creator fees, and cannot keep the recovery key from replacing the stolen one.
- With the **24 words**: everything. Whoever sees the paper has both keys.
- With the **daily key and seven days nobody looks**: ask for new keys, wait, and take over for good. The owner can stop it at any time before, with either key. The wait protects only an owner who looks.
- With a **trading key**: trade paper dollars in the season, and nothing else. A new one takes its place with one signature of the account.
- With the **courier's wallet**: hold orders back, or pick a bad moment among those that meet the condition. The worst price is part of what was signed.

**What depends on somebody else**

- Orders depend on the courier's wallet. If that wallet is ever replaced, waiting orders lapse and have to be signed again. Everything else can go through any wallet.
- The desk of Quantum Perps names the prices, sees when a position reaches one of its lines, and keeps the collateral of open positions out of the free balance. The contract cannot see any of that. A wrong price stays readable for good, with the millisecond it stands for, and can be held against any exchange. A liquidation that was passed over shows in the same way. A position, a close or a cancellation that the desk leaves out is missing on X Layer, and only its trader could show what was signed. Together with a trader the desk could also write down a position afterwards, once it knew how it would end: a signature says who ordered, not when the desk first saw it.
- $UNIX has its price from one pool. Around 500 dollars move it by a tenth, so a position in it is limited to 50 paper dollars and pays double at most.
- X Layer can switch its checks off. Without the one for ML-DSA-65 the daily key stops working. The recovery key goes on through `SlhDsaVerifier`, at the higher price above.
- The page that signs is a web page. Whoever could change it could ask for a signature on something else. Receipts and `npm run verify` show afterwards what was signed, from X Layer alone.
- The account's key is post-quantum. How X Layer itself orders blocks and bridges funds is not changed by it.

**What to know before building on it**

- Whoever delivers a batch picks the gas limit. A target that carries on when one of its own inner calls fails can be given too little gas, so that the inner call fails and the batch still counts as carried out. Put what you expect at least into the call itself, as every trade here does.
- Contracts that send OKB with only 2,300 gas cannot pay an account that exists, because its proxy needs slightly more. The same goes for wallets that insist on a limit of 21,000 gas. Unwrapping WOKB inside the account's own batch works.
- An account's address follows from the factory and its first two keys. If the same factory ever stood at the same address on another chain, those first keys would open the account there, also if they were replaced here.
- X Layer lets an upgraded address take its upgrade back. The site shows what holds at the moment, and Quantum Perps looks when somebody joins. Orders are signed with the ML-DSA-65 trading key either way.
- Nothing on X Layer tells whether two accounts belong to the same person. An account costs nothing, so a season alone is no proof of a person.
- There was no outside audit. The code was read twice from an attacker's side during the event. What was found is fixed, with tests, or listed here.

## Where things are

| | |
| --- | --- |
| `contracts/` | the account, its factory, the conditions, the fallback check, the perps season, and their tests |
| `kit/` | keys from words, digests, signatures, addresses, transactions, reading the season, settling positions. The site and the services use the same files |
| `keep/` | copies what the services write to disk into Postgres, and brings it back when a disk is empty |
| `courier/` | the service that delivers and keeps orders. Its settings are listed at the top of `courier/src/main.ts` |
| `edge/` | the public door of the services: limits per visitor, and nothing gets past it unseen |
| `scripts/` | the local run, the deployment, opening a season, the verification, the ranking, packing a service for its server |

## Licence

MIT, see `LICENSE`. OpenZeppelin Contracts, forge-std and X Layer's SDK keep their own licences, in `contracts/lib` and `kit/vendor`.

Made by UNIX, [@unixlayer](https://x.com/unixlayer)
