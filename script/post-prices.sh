#!/usr/bin/env bash
# Copy the Base mainnet Chainlink Coinbase equity prices into the Base Sepolia test feeds.
# Run it at least once a day (feeds go stale after 25 hours). Uses ADMIN_KEY from .env (the test feeds' owner).
set -euo pipefail
cd "$(dirname "$0")/.."
set -a; . ./.env; set +a
MAINNET=${MAINNET_RPC:-https://mainnet.base.org}
NETWORK=${NETWORK:-base-sepolia}
case "$NETWORK" in
  base-sepolia) R=${DEMO_RPC:-https://sepolia.base.org}; D=deployed/base-sepolia.json ;;
  arc-testnet)  R=${DEMO_RPC:-https://rpc.testnet.arc.io}; D=deployed/arc-testnet.json ;;
  *) echo "unknown NETWORK $NETWORK"; exit 1 ;;
esac
j() { python3 -c "import json; print(json.load(open('$D'))['$1'])"; }

post() { # symbol mainnetFeed testFeed
  local answer
  answer=$(cast call "$2" 'latestRoundData()(uint80,int256,uint256,uint256,uint80)' --rpc-url "$MAINNET" | sed -n '2p' | awk '{print $1}')
  if [ -z "$answer" ] || [ "$answer" -le 0 ]; then echo "$1: no mainnet answer, skipped"; return; fi
  cast send "$3" 'setAnswer(int256)' "$answer" --private-key "$ADMIN_KEY" --rpc-url "$R" >/dev/null
  echo "$1 posted $answer"
}
post tNVDAc 0x04689a41629776563E6822F76f2e57D148d28513 "$(j tNVDAc_feed)"
post tAAPLc 0x787f13dEa48Db0897CbCDD985de77809D837F988 "$(j tAAPLc_feed)"
post tTSLAc 0xFaf869185383a24F8cb00e27BdA6b63B9905DCb4 "$(j tTSLAc_feed)"
