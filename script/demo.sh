#!/usr/bin/env bash
# Base Sepolia demo of StrikeBook: four plans, four endings. Test tokens only.
#   Plan 1 (tNVDAc): paid in full -> buyer gets the stock.
#   Plan 2 (tAAPLc): one instalment, then paid off early -> note repaid early (the "autocall").
#   Plan 3 (tTSLAc): demo crash of -40% on the test feed, buyer stops paying -> after due date + grace the
#                    noteholder settles and receives every unit (conversion below the strike).
#   Plan 4 (tAAPLc): buyer walks away at the live price -> noteholder takes units worth what it is owed,
#                    buyer keeps the rest.
# Every step reads chain state first and is skipped when already done, so the script can be re-run after an RPC
# failure without paying anything twice. Appends transactions to deployed/demo-base-sepolia.log.
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; . ./.env; set +a
# NETWORK=base-sepolia (default) or arc-testnet. Arc amounts are 1/200 of Sepolia's: its faucet gives 20 USDC.
NETWORK=${NETWORK:-base-sepolia}
case "$NETWORK" in
  base-sepolia) RPCS=(https://sepolia.base.org https://base-sepolia-rpc.publicnode.com); D=deployed/base-sepolia.json
                EXPLORER=https://sepolia.basescan.org/tx; USDC_KEY=TestUSDC; SCALE=1; LOG=deployed/demo-base-sepolia.log ;;
  arc-testnet)  RPCS=(https://rpc.testnet.arc.io); D=deployed/arc-testnet.json
                EXPLORER=https://explorer.testnet.arc.io/tx; USDC_KEY=USDC; SCALE=200; LOG=deployed/demo-arc-testnet.log ;;
  *) echo "unknown NETWORK $NETWORK"; exit 1 ;;
esac
R=${RPCS[0]}
j() { python3 -c "import json; print(json.load(open('$D'))['$1'])"; }
amt() { echo $(( $1 / SCALE )); }
BOOK=$(j StrikeBook); USDC=$(j $USDC_KEY)
NVDA=$(j tNVDAc); AAPL=$(j tAAPLc); TSLA=$(j tTSLAc); TSLA_FEED=$(j tTSLAc_feed)
MAX=$(cast max-uint)
PLAN_T='getPlan(uint256)((address,uint8,uint16,uint16,uint16,uint32,uint32,address,uint64,uint32,uint8,uint8,address,address,uint128,uint128,uint128,uint128,uint128,uint128,uint256))'

call() { # read with fallback across RPCs
  local r
  for r in "${RPCS[@]}"; do
    if out=$(cast call "$@" --rpc-url "$r" 2>/dev/null); then echo "$out" | head -1 | awk '{print $1}'; return 0; fi
  done
  echo "read failed: $*" >&2; return 1
}
callraw() { local r; for r in "${RPCS[@]}"; do cast call "$@" --rpc-url "$r" 2>/dev/null && return 0; done; return 1; }
now() { local r; for r in "${RPCS[@]}"; do cast block latest --field timestamp --rpc-url "$r" 2>/dev/null && return 0; done; return 1; }
field() { # plan index -> status|paid
  callraw "$BOOK" "$PLAN_T" "$1" | python3 -c "import sys; t=sys.stdin.read().strip().strip('()').split(', '); print({'status': t[1], 'paid': t[4]}['$2'])"
}

send() { # label key target sig args... ; one attempt per RPC, returns non-zero on failure (caller re-checks state)
  local label=$1 key=$2; shift 2
  local r out hash status
  for r in "${RPCS[@]}"; do
    if out=$(cast send "$@" --private-key "$key" --rpc-url "$r" --json 2>&1); then
      hash=$(echo "$out" | python3 -c "import json,sys; r=json.load(sys.stdin); r=r.get('data') or r; print(r.get('transactionHash',''))")
      status=$(echo "$out" | python3 -c "import json,sys; r=json.load(sys.stdin); r=r.get('data') or r; print(r.get('status',''))")
      if [ "$status" = "0x1" ]; then echo "$label $EXPLORER/$hash" | tee -a "$LOG"; return 0; fi
      echo "REVERTED: $label $hash" | tee -a "$LOG"; return 1
    fi
    echo "send failed on $r for '$label'; re-checking state before any retry" >&2
    return 1
  done
}

# until <check> ; do <send> ; done, with a state re-check before every attempt
step() { # label check-fn send-args...
  local label=$1 check=$2; shift 2
  local i
  for i in 1 2 3 4 5; do
    if $check; then return 0; fi
    send "$label" "$@" || sleep 6
  done
  if $check; then return 0; fi
  echo "GAVE UP: $label" | tee -a "$LOG"; exit 1
}

nh_approved() { [ "$(call "$USDC" 'allowance(address,address)(uint256)' "$NOTEHOLDER_ADDRESS" "$BOOK")" != "0" ]; }
buyer_approved() { [ "$(call "$USDC" 'allowance(address,address)(uint256)' "$BUYER_ADDRESS" "$BOOK")" != "0" ]; }
offers_at_least() { [ "$(call "$BOOK" 'offerCount()(uint256)')" -ge "$1" ]; }
plans_at_least() { [ "$(call "$BOOK" 'planCount()(uint256)')" -ge "$1" ]; }
paid_at_least() { [ "$(field "$1" status)" != "1" ] || [ "$(field "$1" paid)" -ge "$2" ]; }
not_active() { [ "$(field "$1" status)" != "1" ]; }

echo "== run started $(date -u +%FT%TZ)" | tee -a "$LOG"
echo "== approvals"
step "noteholder approves StrikeBook" nh_approved "$NOTEHOLDER_KEY" "$USDC" "approve(address,uint256)" "$BOOK" "$MAX"
step "buyer approves StrikeBook" buyer_approved "$BUYER_KEY" "$USDC" "approve(address,uint256)" "$BOOK" "$MAX"

echo "== noteholder posts four notes (3 instalments, 3-minute periods, 1-minute grace)"
o1() { offers_at_least 1; }; o2() { offers_at_least 2; }; o3() { offers_at_least 3; }; o4() { offers_at_least 4; }
step "offer 1: $(amt 650000000) units of USDC on tNVDAc, 35% down, 1.00%/period" o1 "$NOTEHOLDER_KEY" "$BOOK" \
  "createOffer(address,uint128,uint16,uint16,uint16,uint32,uint32)" "$NVDA" "$(amt 650000000)" 3500 100 3 180 60
step "offer 2: $(amt 750000000) units of USDC on tAAPLc, 25% down, 0.50%/period" o2 "$NOTEHOLDER_KEY" "$BOOK" \
  "createOffer(address,uint128,uint16,uint16,uint16,uint32,uint32)" "$AAPL" "$(amt 750000000)" 2500 50 3 180 60
step "offer 3: $(amt 700000000) units of USDC on tTSLAc, 30% down, 0.80%/period" o3 "$NOTEHOLDER_KEY" "$BOOK" \
  "createOffer(address,uint128,uint16,uint16,uint16,uint32,uint32)" "$TSLA" "$(amt 700000000)" 3000 80 3 180 60
step "offer 4: $(amt 750000000) units of USDC on tAAPLc, 25% down, 0.50%/period" o4 "$NOTEHOLDER_KEY" "$BOOK" \
  "createOffer(address,uint128,uint16,uint16,uint16,uint32,uint32)" "$AAPL" "$(amt 750000000)" 2500 50 3 180 60

echo "== buyer takes all four"
p1() { plans_at_least 1; }; p2() { plans_at_least 2; }; p3() { plans_at_least 3; }; p4() { plans_at_least 4; }
step "plan from offer 1 opened" p1 "$BUYER_KEY" "$BOOK" "openPlan(uint256,uint256,uint256)" 1 10000000000 0
step "plan from offer 2 opened" p2 "$BUYER_KEY" "$BOOK" "openPlan(uint256,uint256,uint256)" 2 10000000000 0
step "plan from offer 3 opened" p3 "$BUYER_KEY" "$BOOK" "openPlan(uint256,uint256,uint256)" 3 10000000000 0
step "plan from offer 4 opened" p4 "$BUYER_KEY" "$BOOK" "openPlan(uint256,uint256,uint256)" 4 10000000000 0

echo "== plan 1: paid in full"
c11() { paid_at_least 1 1; }; c12() { paid_at_least 1 2; }; c13() { not_active 1; }
step "plan 1 instalment 1" c11 "$BUYER_KEY" "$BOOK" "pay(uint256)" 1
step "plan 1 instalment 2" c12 "$BUYER_KEY" "$BOOK" "pay(uint256)" 1
step "plan 1 instalment 3 (final)" c13 "$BUYER_KEY" "$BOOK" "pay(uint256)" 1

echo "== plan 2: one instalment, then early payoff"
c21() { paid_at_least 2 1; }; c22() { not_active 2; }
step "plan 2 instalment 1" c21 "$BUYER_KEY" "$BOOK" "pay(uint256)" 2
step "plan 2 paid off early" c22 "$BUYER_KEY" "$BOOK" "payoff(uint256)" 2

echo "== plan 4: buyer walks away at the live price"
c4() { not_active 4; }
step "plan 4 walk-away (settle by owner)" c4 "$BUYER_KEY" "$BOOK" "settle(uint256)" 4

echo "== plan 3: demo crash on the test TSLA feed, then default"
if [ "$(field 3 status)" = "1" ]; then
  LIVE=$(cast call 0xFaf869185383a24F8cb00e27BdA6b63B9905DCb4 'latestRoundData()(uint80,int256,uint256,uint256,uint80)' --rpc-url https://mainnet.base.org | sed -n '2p' | awk '{print $1}')
  CRASH=$((LIVE * 6 / 10))
  DEFAULT_AT=$(call "$BOOK" 'defaultAt(uint256)(uint256)' 3)
  while [ "$(now)" -le "$DEFAULT_AT" ]; do sleep 10; done
  crashed() { [ "$(callraw "$TSLA_FEED" 'latestRoundData()(uint80,int256,uint256,uint256,uint80)' | sed -n '2p' | awk '{print $1}')" = "$CRASH" ]; }
  step "DEMO ONLY: test feed tTSLAc set to 60% of live ($CRASH, live $LIVE)" crashed "$ADMIN_KEY" "$TSLA_FEED" "setAnswer(int256)" "$CRASH"
  c3() { not_active 3; }
  step "plan 3 settled by noteholder after default" c3 "$NOTEHOLDER_KEY" "$BOOK" "settle(uint256)" 3
  restored() { [ "$(callraw "$TSLA_FEED" 'latestRoundData()(uint80,int256,uint256,uint256,uint80)' | sed -n '2p' | awk '{print $1}')" = "$LIVE" ]; }
  step "test feed tTSLAc restored to live ($LIVE)" restored "$ADMIN_KEY" "$TSLA_FEED" "setAnswer(int256)" "$LIVE"
fi

echo "== claims"
for t in "$USDC" "$TSLA" "$AAPL"; do
  done_nh() { [ "$(call "$BOOK" 'claimable(address,address)(uint256)' "$NOTEHOLDER_ADDRESS" "$t")" = "0" ]; }
  step "noteholder claims $t" done_nh "$NOTEHOLDER_KEY" "$BOOK" "claim(address,address)" "$t" "$NOTEHOLDER_ADDRESS"
done
for t in "$NVDA" "$AAPL"; do
  done_b() { [ "$(call "$BOOK" 'claimable(address,address)(uint256)' "$BUYER_ADDRESS" "$t")" = "0" ]; }
  step "buyer claims $t" done_b "$BUYER_KEY" "$BOOK" "claim(address,address)" "$t" "$BUYER_ADDRESS"
done

echo "== final state" | tee -a "$LOG"
for p in 1 2 3 4; do
  st=$(field "$p" status); case "$st" in 1) st=Active;; 2) st=Repaid;; 3) st=Settled;; esac
  echo "plan $p: $st, instalments paid $(field "$p" paid)" | tee -a "$LOG"
done
for who in NOTEHOLDER BUYER; do
  a=${who}_ADDRESS
  echo "$who USDC $(call "$USDC" 'balanceOf(address)(uint256)' "${!a}") tNVDAc $(call "$NVDA" 'balanceOf(address)(uint256)' "${!a}") tAAPLc $(call "$AAPL" 'balanceOf(address)(uint256)' "${!a}") tTSLAc $(call "$TSLA" 'balanceOf(address)(uint256)' "${!a}")" | tee -a "$LOG"
done
echo "StrikeBook holds USDC $(call "$USDC" 'balanceOf(address)(uint256)' "$BOOK"), tNVDAc $(call "$NVDA" 'balanceOf(address)(uint256)' "$BOOK"), tAAPLc $(call "$AAPL" 'balanceOf(address)(uint256)' "$BOOK"), tTSLAc $(call "$TSLA" 'balanceOf(address)(uint256)' "$BOOK") (all should be 0)" | tee -a "$LOG"
echo "DONE" | tee -a "$LOG"
