import * as jwt from 'jsonwebtoken';
import { error } from '../source/utility/helper/common';
import * as messages from '../source/utility/helper/constants/message';
import * as Enums from '../source/utility/helper/constants/enum';
import { AccountModel } from '../source/model/account/account-model';
import { userModel } from '../source/model/user/user-model';
import { syncExpiredStatus, parentAdminInactive } from '../source/utility/helper/payment-expiry';
import { sessionTooOld, revokedBy } from '../source/utility/helper/session';
import { resolveActorId } from '../source/utility/helper/tenant-scope';
import { runWithActor } from '../source/utility/helper/audit';
import { runForTenant } from '../source/utility/helper/transaction';
import { errorText } from "../source/utility/helper/error-text";

const config = process.env as any;

// Paths (after /api) a tenant may call before its first-login setup is done.
const SETUP_EXEMPT_PREFIXES = ["/auth/", "/setup", "/geo/"];
const isSetupExempt = (req: any): boolean => {
    const path = (String(req.originalUrl || "").split("?")[0] || "").replace(/^\/api/, "");
    return SETUP_EXEMPT_PREFIXES.some((p) => path === p.replace(/\/$/, "") || path.startsWith(p));
};

const verifyToken = async (req: any, res: any, next: any): Promise<void> => {
    let token: string | undefined = req.headers.authorization;
    if (!token) {
         res.json(error(messages.Messages.MSG_TOKEN_REQUIRED, Enums.ErrorCode.token_required));
         return;
    } else {
        token = token.split(" ")[1];
    }

    let decoded: any;
    try {
        decoded = jwt.verify(token, config.TOKEN_KEY);
    } catch (err: any) {
         if (err instanceof jwt.TokenExpiredError) {
             res.json(error(messages.Messages.MSG_TOKEN_EXPIRED, Enums.ErrorCode.token_invalid));
             return;
         }
         res.json(error(messages.Messages.MSG_TOKEN_INVALID, Enums.ErrorCode.token_invalid));
         return;
    }

    // Live check, on every request — this is what makes deactivating an
    // account (or a Merchant's payment expiring) take effect immediately,
    // instead of only once the JWT's own expiry eventually arrives.
    try {
        const account = await AccountModel.findOne({ _id: decoded.id });
        if (!account) {
            res.json(error(messages.Messages.MSG_TOKEN_INVALID, Enums.ErrorCode.token_invalid));
            return;
        }
        // Absolute session lifetime: the token is re-issued on every response,
        // so without this a session that keeps being used never ends.
        if (sessionTooOld(decoded)) {
            res.json(error(messages.Messages.MSG_TOKEN_EXPIRED, Enums.ErrorCode.token_invalid));
            return;
        }
        // Logout / password change ends every session started before it.
        if (!decoded.isSubUser && revokedBy(account, decoded)) {
            res.json(error(messages.Messages.MSG_TOKEN_EXPIRED, Enums.ErrorCode.token_invalid));
            return;
        }
        await syncExpiredStatus(account);
        if (account.status !== Enums.AccountStatus.active) {
            res.json(error(messages.Messages.MSG_USER_DEACTIVATED, Enums.ErrorCode.de_active));
            return;
        }
        // A Merchant is blocked while its parent Admin is inactive/expired.
        if (await parentAdminInactive(account)) {
            res.json(error(messages.Messages.MSG_USER_DEACTIVATED, Enums.ErrorCode.de_active));
            return;
        }
        // Tenant parent comes from the live Account, never the token: a
        // Merchant re-linked to another Admin (or unlinked) must tag new
        // records with its CURRENT Admin, not the one it had at login.
        decoded.adminId = account.adminId ? String(account.adminId) : null;

        // First-login setup gate: an Admin/Merchant whose setup isn't done can
        // only reach login/session, the setup endpoints and the lookup lists
        // the setup form needs. Everything else answers setup_required, so no
        // business data can be created before opening balances exist.
        if (
            (account.role === Enums.AccountRole.admin || account.role === Enums.AccountRole.merchant) &&
            !account.setupCompletedAt &&
            !isSetupExempt(req)
        ) {
            res.json(error(messages.Messages.MSG_SETUP_REQUIRED, Enums.ErrorCode.setup_required));
            return;
        }

        // Sub-user session: re-load the user + their Role on every request so
        // deactivating the user, or editing their Role's permissions, takes
        // effect immediately (same philosophy as the Account check above).
        if (decoded.isSubUser && decoded.sub) {
            const subUser = await userModel
                .findOne({ _id: decoded.sub, action_type: { $ne: Enums.ActivityFlag.delete } })
                .populate({ path: 'roleId', select: 'permissions status ownDataOnly' });
            if (!subUser || subUser.status !== 'active') {
                res.json(error(messages.Messages.MSG_USER_DEACTIVATED, Enums.ErrorCode.de_active));
                return;
            }
            if (revokedBy(subUser, decoded)) {
                res.json(error(messages.Messages.MSG_TOKEN_EXPIRED, Enums.ErrorCode.token_invalid));
                return;
            }
            const role = subUser.roleId as any;
            // An inactive Role grants nothing: deactivating it must take effect
            // for users who already hold it, not only hide it from pickers.
            decoded.permissions = role?.status !== 'inactive' && Array.isArray(role?.permissions) ? role.permissions : [];
            // Re-read live too, so linking/unlinking an employee applies at once.
            decoded.employeeId = subUser.employeeId ? String(subUser.employeeId) : null;
            decoded.ownDataOnly = Boolean(role?.ownDataOnly);
        }
    } catch (err) {
        res.json(error(messages.Messages.MSG_DB_CONNECTION_ERROR, Enums.ErrorCode.exception, errorText(err)));
        return;
    }

    req.user = decoded;
    req.headers.authorization = `Bearer ${token}`;
    runForTenant(String(decoded.id), () => runWithActor(resolveActorId(decoded), () => next()));
};

export {verifyToken};
