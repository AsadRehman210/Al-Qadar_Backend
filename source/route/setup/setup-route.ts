import { Router } from "express";
import { getSetup, completeSetup, getProfile, updateProfile } from "../../controller/setup/setup-controller";
import { verifyToken } from "../../../middleware/auth";
import { requireRole } from "../../../middleware/role";
import { AccountRole } from "../../utility/helper/constants/enum";

const tenantOnly = requireRole(AccountRole.admin, AccountRole.merchant);

// First-login setup (reachable before setup is complete — see middleware/auth.ts).
export const setupRoute = Router();
setupRoute.get("/", verifyToken, tenantOnly, getSetup).post("/complete", verifyToken, tenantOnly, completeSetup);

// Settings → Company profile.
export const tenantProfileRoute = Router();
tenantProfileRoute.get("/", verifyToken, tenantOnly, getProfile).put("/", verifyToken, tenantOnly, updateProfile);
