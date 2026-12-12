#!/usr/bin/env bash
# The keeper against the live BasketBook (version 3), on a local copy ("fork") of Base mainnet.
# Run it on the fork that web/scripts/fork-app.ts has just finished with: plan 1 is paid in full, plan 2 was stopped
# by its buyer, plan 3 is open and nobody pays it again. The keeper runs as it does in production
# ("python -m lium_keeper once" and "... report"): first a dry run, then sending, before and after the time plan 3
# can be stopped (the fork's clock is moved forward). After each pass the contract is read and checked.
#
#   script/keeper-fork.sh http://127.0.0.1:8611
#
# Safety: refuses any RPC that is not an anvil fork on this machine. The keeper's wallet is derived from a public
# phrase and exists only on the fork; it must never hold real money. The keeper gets its settings from this script
# alone (env -i), so no real key or service reaches it. Exits with code 1 on any failed check.
set -u
cd "$(dirname "$0")/.."
R=${1:?usage: script/keeper-fork.sh <fork rpc url>}
case "$R" in http://127.0.0.1:*|http://localhost:*) ;; *) echo "Refused: $R is not on this machine."; exit 1 ;; esac
cast rpc anvil_nodeInfo --rpc-url "$R" >/dev/null 2>&1 || { echo "Refused: $R is not an anvil fork."; exit 1; }
j() { python3 -c "import json; print(json.load(open('deployed/$1'))['$2'])"; }
B=$(j base-mainnet-basketbook-v3.json BasketBook); SAFE=$(j base-mainnet-basketbook-v3.json funder); USDC=$(j base-mainnet-basketbook-v3.json USDC)
PB=$(j base-mainnet-planbook.json PlanBook)
PY=.venv/bin/python; [ -x "keeper/$PY" ] || PY=python3
SECOND=$(cast wallet address --private-key "$(cast keccak 'lium own fork app: warm-up')")   # plan 3's buyer, as in fork-app.ts
K=$(cast keccak 'lium own fork app: keeper')
KA=$(cast wallet address --private-key "$K")
# The stocks of the two live baskets: the first five are Big-Tech Five, all seven are Mag 7.
NAMES=(AAPLc MSFTc GOOGLc AMZNc METAc NVDAc TSLAc)
TOKS=(0xb200000000000000000000C2e324d24d7eEcd1fb 0xB200000000000000000000Ab99cFa739E253872B 0xb2000000000000000000002D0BA3164cc74f58B7 0xb200000000000000000000d9192b6B456483C2E8 0xb2000000000000000000008bC8786B856E61707C 0xb20000000000000000000078ee7ce2fE4908108C 0xb2000000000000000000001e800a7f5189430cD0)
PASS=0; FAIL=0

num() { cast call "$@" --rpc-url "$R" | awk '{print $1}'; }
usd() { awk -v v="$1" 'BEGIN{printf "$%.2f", v/1e6}'; }
tok() { awk -v v="$1" 'BEGIN{printf "%.8f", v/1e8}'; }
clock() { date -u -r "$(cast block latest --field timestamp --rpc-url "$R")" '+%a %d %b %Y %H:%M:%S UTC'; }
jump() { cast rpc evm_setNextBlockTimestamp "$1" --rpc-url "$R" >/dev/null; cast rpc evm_mine --rpc-url "$R" >/dev/null; }
check() { if [ "$1" = yes ]; then PASS=$((PASS+1)); echo "  [ok] $2"; else FAIL=$((FAIL+1)); echo "  [FAILED] $2"; fi; }
is() { if [ "$1" = "$2" ]; then echo yes; else echo no; fi; }

# plan <id>: "status paid balance"
plan() { cast call "$B" 'getPlan(uint256)((address,uint8,uint8,uint8,uint32,uint16,address,uint64,address,uint256,uint256,uint256,uint256,uint256,uint32[],uint256[],uint256[]))' "$1" --rpc-url "$R" | awk -F', ' '{split($10,b," "); print $2, $4, b[1]}'; }
word() { case "$1" in 1) echo active;; 2) echo "paid in full";; 3) echo stopped;; *) echo "status $1";; esac; }
# The contract counts an early pay-off as one payment, so a plan paid off after one payment reads "2 of 3".
plans() { for i in 1 2 3; do set -- $i $(plan $i); echo "    plan $1: $(word "$2"), $3 of 3 payments made, $(usd "$4") left to pay"; done; }

# Fills SW (Safe's wallet), SC (waiting in the contract for the Safe), WW and WC (the same for plan 3's buyer), and the Safe's USDC.
read_state() {
  SUW=$(num "$USDC" 'balanceOf(address)(uint256)' "$SAFE"); SUC=$(num "$B" 'claimable(address,address)(uint256)' "$SAFE" "$USDC")
  for i in 0 1 2 3 4 5 6; do
    SW[$i]=$(num "${TOKS[$i]}" 'balanceOf(address)(uint256)' "$SAFE"); SC[$i]=$(num "$B" 'claimable(address,address)(uint256)' "$SAFE" "${TOKS[$i]}")
    WW[$i]=$(num "${TOKS[$i]}" 'balanceOf(address)(uint256)' "$SECOND"); WC[$i]=$(num "$B" 'claimable(address,address)(uint256)' "$SECOND" "${TOKS[$i]}")
  done
}
show_state() {
  read_state; plans
  echo "    The Safe's USDC: $(usd "$SUW") in its wallet, $(usd "$SUC") waiting in the contract"
  printf '    %-7s %14s %14s %16s %16s\n' token 'Safe wallet' 'Safe waiting' 'plan 3 wallet' 'plan 3 waiting'
  for i in 0 1 2 3 4 5 6; do printf '    %-7s %14s %14s %16s %16s\n' "${NAMES[$i]}" "$(tok "${SW[$i]}")" "$(tok "${SC[$i]}")" "$(tok "${WW[$i]}")" "$(tok "${WC[$i]}")"; done
}
# keeper <dry|send> <command>: what it prints goes to $OUT and to the screen. A keeper that ends with an error is a failed check.
keeper() {
  local extra=(DRY_RUN=true) rc; [ "$1" = send ] && extra=(DRY_RUN=false KEEPER_PRIVATE_KEY="$K")
  OUT=$(cd keeper && env -i PATH="$PATH" HOME="$HOME" KEEPER_CHAIN_ID=8453 KEEPER_RPC_URL="$R" PLANBOOK_ADDRESS="$PB" PRICING_ENABLED=false "${extra[@]}" "$PY" -m lium_keeper "$2" 2>&1); rc=$?
  { echo "$OUT"; echo "exit code: $rc"; } | sed 's/^/    | /'
  [ $rc = 0 ] || check no "The keeper ended without an error (its exit code was $rc)"
}
lines() { echo "$OUT" | grep -c "$1"; }

[ "$(num "$B" 'planCount()(uint256)')" = 3 ] || { echo "Refused: this fork does not hold the three plans web/scripts/fork-app.ts leaves. Run that first."; exit 1; }
echo "LIUM cash: THE KEEPER AGAINST BASKETBOOK VERSION 3, ON A LOCAL COPY OF BASE"
echo "Everything below happens on a private copy of the Base network on this computer (an anvil fork): the copy that"
echo "web/scripts/fork-app.ts has just used. No real money moves and nothing is sent to the real network."
echo "The keeper is the repository's own code (keeper/lium_keeper), run as 'python -m lium_keeper once' and '... report',"
echo "with these settings only: the copy as its node, chain id 8453, the single-stock contract's address, pricing off."
echo "Basket contract (BasketBook version 3), the live address: $B"
echo "The keeper's wallet exists only on the copy: $KA. Its key is made from a public phrase in this script."
echo "On the real Base network that address holds $(cast balance "$KA" --rpc-url https://mainnet.base.org) wei."
echo "Plan 3's wallet (also only on the copy): $SECOND"
echo "Run on $(date '+%d %B %Y, %H:%M Singapore time'). The copy's clock: $(clock)."
cast rpc anvil_setBalance "$KA" 0xde0b6b3a7640000 --rpc-url "$R" >/dev/null
DUE=$(num "$B" 'defaultAt(uint256)(uint256)' 3)
echo
echo "1. Where things stand before the keeper runs"
echo "--------------------------------------------"
show_state
echo "    Plan 3 can be stopped after $(date -u -r "$DUE" '+%a %d %b %Y %H:%M:%S UTC') (its first payment date; the grace is 0 days)."
A_SUW=$SUW; A_SUC=$SUC; A_SC=("${SC[@]}"); A_SW=("${SW[@]}"); A_WC=("${WC[@]}")

echo
echo "2. A dry run, 35 days before the first payment date (the keeper's default: it sends nothing)"
echo "--------------------------------------------------------------------------------------------"
keeper dry once
read_state
check "$(is "$(lines 'stopped basket plan')" 0)" "It does not stop any plan"
check "$(is "$(lines 'dry run: not sent')" 13)" "It lists 13 transfers it would make: the Safe's USDC, the Safe's seven tokens from the stopped plan, plan 3's five paid-for tokens"
check "$(is "$SUC ${SC[*]} ${WC[*]}" "$A_SUC ${A_SC[*]} ${A_WC[*]}")" "Nothing moved: every amount waiting in the contract is unchanged"

echo
echo "3. The same pass with sending switched on (DRY_RUN=false)"
echo "---------------------------------------------------------"
keeper send once
show_state
check "$(is "$(lines 'stopped basket plan')" 0)" "It does not stop any plan"
check "$(is "$(plan 3 | awk '{print $1}')" 1)" "Plan 3 is still active"
check "$(is "$SUC $((SUW - A_SUW))" "0 $A_SUC")" "The Safe's $(usd "$A_SUC") left the contract and reached the Safe's wallet"
ok=yes; for i in 0 1 2 3 4 5 6; do [ "${SC[$i]}" = 0 ] && [ "$((SW[i] - A_SW[i]))" = "${A_SC[$i]}" ] || ok=no; done
check $ok "The Safe's three quarters of the stopped plan's seven tokens reached the Safe's wallet, to the last unit"
ok=yes; for i in 0 1 2 3 4; do [ "${WC[$i]}" = 0 ] && [ "${WW[$i]}" = "${A_WC[$i]}" ] && [ "${WW[$i]}" != 0 ] || ok=no; done
check $ok "Plan 3's buyer received the quarter of each of five tokens that the down payment paid for, while the plan is still open"
B_SUW=$SUW; B_SW=("${SW[@]}"); B_WW=("${WW[@]}")

echo
echo "4. Two minutes before plan 3 can be stopped (the copy's clock is moved forward)"
echo "-------------------------------------------------------------------------------"
jump $((DUE - 120)); echo "    The copy's clock: $(clock)"
keeper dry once
check "$(is "$(lines 'stopped basket plan')" 0)" "It does not stop plan 3 early"

echo
echo "5. One second after the time: a dry run"
echo "---------------------------------------"
jump $((DUE + 1)); echo "    The copy's clock: $(clock)"
keeper dry once
check "$(is "$(lines 'stopped basket plan 3 under the keep rule \[dry run: not sent\]')" 1)" "It says it would stop plan 3 under the keep rule"
check "$(is "$(plan 3 | awk '{print $1}')" 1)" "Plan 3 is still active: the dry run sent nothing"

echo
echo "6. The same pass with sending switched on"
echo "-----------------------------------------"
keeper send once
show_state
check "$(is "$(lines 'stopped basket plan 3 under the keep rule (')" 1)" "The keeper stopped plan 3"
check "$(is "$(plan 3 | awk '{print $1, $2}')" "3 0")" "On the contract plan 3 is stopped, with no payment made after the down payment"
ok=yes; for i in 0 1 2 3 4 5 6; do [ "${SC[$i]}" = 0 ] && [ "${WC[$i]}" = 0 ] || ok=no; done
check $ok "No token is left waiting in the contract for the Safe or for plan 3's buyer"
ok=yes; for i in 0 1 2 3 4; do [ "${WW[$i]}" = "${B_WW[$i]}" ] || ok=no; d=$((SW[i] - B_SW[i] - 3 * WW[i])); [ $d -ge -3 ] && [ $d -le 3 ] || ok=no; done
check $ok "Keep rule: the buyer keeps the quarter paid for; the other three quarters of each of five tokens reached the Safe"
if [ "$SUC" -lt 10000000 ]; then check "$(is "$SUW" "$B_SUW")" "The plan's coupons, $(usd "$SUC"), came back to the Safe inside the contract and wait there: the keeper sends the Safe's USDC from \$10 up"
else check no "Expected less than \$10 of USDC waiting for the Safe, found $(usd "$SUC")"; fi

echo
echo "7. One more pass: nothing left to do"
echo "------------------------------------"
keeper send once
check "$(is "$(lines 'claimFor\|stopped basket plan')" 0)" "The keeper sends nothing more"

echo
echo "8. The daily report"
echo "-------------------"
keeper dry report
check "$(is "$(lines 'daily report, basket plans')" 1)" "The report has its part for the basket contract"

echo
if [ $FAIL = 0 ]; then echo "RESULT: all $PASS checks passed."; else echo "RESULT: $FAIL of $((PASS+FAIL)) checks FAILED."; exit 1; fi
