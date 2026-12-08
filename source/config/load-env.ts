// Side-effect only: load .env as early as possible so DB_ADDRESS / TOKEN_KEY
// exist before database.ts / agenda.ts read process.env at module load.
import dotenv from "dotenv";
dotenv.config();
