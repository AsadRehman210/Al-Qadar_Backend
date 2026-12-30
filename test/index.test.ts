// Money and stock tests. Run with `npm test`; needs MongoDB on this machine.
import { after, before } from "node:test";
import { startServer, stopServer } from "./helpers/server";

before(startServer, { timeout: 120_000 });
after(stopServer);

import "./sales";
import "./purchases";
import "./finance";
import "./hr-search";
import "./payroll";
import "./quotations-returns";
import "./warehouse";
import "./assets-leave-access";
import "./party-statements";
import "./validation";
import "./attendance";
import "./attendance-groups";
import "./attendance-status";
import "./attendance-late";
import "./attendance-policy";
import "./attendance-requests";
import "./attendance-review";
import "./attendance-import";
import "./attendance-devices";
import "./account-history";
import "./account-lock";
import "./leave-types";
import "./exit-notice";
import "./own-data-and-files";
import "./hr-masters";
import "./hr-applications";
import "./hr-pay";
import "./hr-talent";
import "./hr-policy-limits";
import "./hr-attendance";
