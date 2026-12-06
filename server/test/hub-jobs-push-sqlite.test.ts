import { after } from "node:test";
import { jobStoreContract, pushContract, queueContract, sqliteBackend } from "./hub-jobs-backends.ts";

const backend = sqliteBackend();
after(() => backend.dispose());
jobStoreContract(backend);
queueContract(backend);
pushContract(backend);
