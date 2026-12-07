# Local Hosting, Supabase Migration & Vercel Deployment Guide

Your repository is configured so the **exact same 28 Lambda functions** can run:
1. **Locally on `http://localhost:3000`** (Express + Python bridge)
2. **Backed by Supabase PostgreSQL** (all 22 tables & 331 items already migrated!)
3. **Deployed to Vercel** (`vercel.json` + `api/*.js`)

---

## 1. How the Database Switch Works (DynamoDB → Supabase)

- **Supabase Project:** `flmpthjgigedybomqkaj` (`https://flmpthjgigedybomqkaj.supabase.co`)
- **Database Pooler (IPv4-compatible):** Configured in `.env` (`DATABASE_URL`) using Supabase's Session Pooler (`aws-1-ap-southeast-1.pooler.supabase.com:5432`).
- **Schema:** [`supabase/migrations/20261207000001_init_amai_tables.sql`](file:///Users/manirajsrikoti/amai-aws-repo/supabase/migrations/20261207000001_init_amai_tables.sql) creates all 22 tables in `public` with their exact DynamoDB primary keys, a `data JSONB` column + GIN index, and Row Level Security (`ENABLE ROW LEVEL SECURITY`) enabled on every table.
- **Transparent Shims:**
  - Node: [`shared/runtime/node/aws-shims.js`](file:///Users/manirajsrikoti/amai-aws-repo/shared/runtime/node/aws-shims.js)
  - Python: [`shared/runtime/python/aws_shims.py`](file:///Users/manirajsrikoti/amai-aws-repo/shared/runtime/python/aws_shims.py)
  - Controlled by env vars in `.env`:
    - `DB_PROVIDER=supabase` (set to `dynamodb` to hit AWS DynamoDB)
    - `STORAGE_PROVIDER=local` (set to `s3` to hit AWS S3)
    - `LOCAL_LAMBDA_BRIDGE=true` (invokes local Node/Python Lambdas directly)

To re-run the DynamoDB → Supabase data migration anytime:
```bash
npm run db:migrate
```

---

## 2. Running the Full Stack Locally

1. Ensure `.env` has your AWS credentials (for Amazon Bedrock / Location / Chime calls) or run with your `~/.aws/credentials` active locally.
2. Start the local server:
   ```bash
   npm start
   ```
3. Open in your browser:
   - Landing page: `http://localhost:3000/`
   - Chat UI: `http://localhost:3000/chat.html`
   - Instagram Connect: `http://localhost:3000/connect.html`
   - Direct Call UI: `http://localhost:3000/phone_call.html`
   - Health check: `http://localhost:3000/api/health`
4. Invoke any of the 28 Lambdas directly via HTTP:
   ```bash
   curl -X POST http://localhost:3000/api/lambda/amai-rag \
     -H "Content-Type: application/json" \
     -d '{"query":"marketing budget for bakery","industry":"bakery","city":"Hyderabad","user_budget":25000}'
   ```
5. Run the automated verification suite:
   ```bash
   npm run test:local
   ```

---

## 3. Deploying to Vercel

[`vercel.json`](file:///Users/manirajsrikoti/amai-aws-repo/vercel.json) and `api/` are pre-configured for Vercel:
- Static frontend pages (`frontend/*`) + `s3-assets/amai-pdfs-maniraj/*` are built into `public/`.
- Serverless API routes:
  - `/api/health` → Supabase + Lambda registry check
  - `/api/chat` → `amai-orchestrator-agent`
  - `/api/auth/instagram/callback` → `amai-auth-handler`
  - `/api/whatsapp/approval` → `amai-whatsapp-approval`
  - `/api/initiate-call` → `amai-chime-call`
  - `/api/lambda/[name]` → any Node.js Lambda in `lambdas/`

### Steps to Deploy:
1. Install and log in to Vercel CLI (if not already):
   ```bash
   npm install -g vercel
   vercel login
   vercel link
   ```
2. Add your environment variables from `.env` to Vercel (including `DATABASE_URL`, `DB_PROVIDER=supabase`, `LOCAL_LAMBDA_BRIDGE=true`, `STORAGE_PROVIDER=local`, `AWS_REGION=us-east-1`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `SERPER_API_KEY`, `APP_ID`, `APP_SECRET`, etc.).
   - **Important for Vercel:** Leave `SALES_AGENT`, `RAG_AGENT`, `PDF_AGENT`, `CALL_AGENT` **unset** on Vercel unless you want `amai-orchestrator-agent` to call Python Lambdas remotely on AWS—when unset, `amai-orchestrator-agent` runs in **inline Node.js mode** + calls Node `amai-rag` directly!
3. Deploy a preview first:
   ```bash
   vercel deploy
   ```
4. Once verified, deploy to production:
   ```bash
   vercel deploy --prod
   ```
