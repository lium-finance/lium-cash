// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

/// @notice The 12 Coinbase stock tokens routed on Base mainnet, with their Chainlink feeds and launch floors.
/// @dev Minimum down payments from the 26 Nov 2026 pricing (month one at 29-day implied volatility, 8% APR covered).
///      SPCX has six months of history and is routed but not listed. Feed addresses were read back on 26 Nov 2026
///      and each returned the matching "Coinbase <TICKER>" description.
library Listings {
    struct Listing {
        string symbol;
        address token;
        address feed;
        uint16 minDownBps;
        bool list;
    }

    function all() internal pure returns (Listing[12] memory ls) {
        ls[0] = Listing("AAPLc", 0xb200000000000000000000C2e324d24d7eEcd1fb, 0x787f13dEa48Db0897CbCDD985de77809D837F988, 2500, true);
        ls[1] = Listing("MSFTc", 0xB200000000000000000000Ab99cFa739E253872B, 0xeB10A6c9aa7E537aEd766C08c35Dae35B321b18c, 2500, true);
        ls[2] = Listing("AMZNc", 0xb200000000000000000000d9192b6B456483C2E8, 0x06A8E4b3aBB3B7543d8396FB2B763d22820cB295, 2500, true);
        ls[3] = Listing("GOOGLc", 0xb2000000000000000000002D0BA3164cc74f58B7, 0x5bF49E0ffA937CE2FfF033c739aD7C634c4D34F2, 2500, true);
        ls[4] = Listing("METAc", 0xb2000000000000000000008bC8786B856E61707C, 0x6526aE6797A76123638b863AeE4dD27Ba4E4b27D, 2500, true);
        ls[5] = Listing("TSLAc", 0xb2000000000000000000001e800a7f5189430cD0, 0xFaf869185383a24F8cb00e27BdA6b63B9905DCb4, 3000, true);
        ls[6] = Listing("NVDAc", 0xb20000000000000000000078ee7ce2fE4908108C, 0x04689a41629776563E6822F76f2e57D148d28513, 3500, true);
        ls[7] = Listing("INTCc", 0xB2000000000000000000004AFF16039bA04bdFBc, 0xAB657C39bac0D5886250D70849e2E3E008F2EECB, 3500, true);
        ls[8] = Listing("CRCLc", 0xB20000000000000000000019f6E7C675b73C2e4D, 0x0231cF2635D1E17bB5c2462cc7504Ba1fBd61f33, 4000, true);
        ls[9] = Listing("MSTRc", 0xb2000000000000000000004884b426556b92883d, 0xB3cE282CD188b35DA0E38D8Bc7d58e33173D202a, 5000, true);
        ls[10] = Listing("SNDKc", 0xb200000000000000000000397293Cb8cda9a10c5, 0x388b0dC46C0Fb05A74BeE0994fa5b02c6Fcca2eA, 5000, true);
        ls[11] = Listing("SPCXc", 0xb2000000000000000000007b9fcbd005511aCBd5, 0x6A634B235903C4ad6376892180d6fF8612e3Fa68, 3500, false);
    }
}
