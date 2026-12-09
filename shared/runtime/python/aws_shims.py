"""
AMAI Runtime Shims (Python)
───────────────────────────
Drop-in boto3 replacement for Python Lambdas when running locally or on Vercel:
  - DB_PROVIDER=supabase      -> routes boto3.resource('dynamodb').Table(...) to Supabase Postgres
  - LOCAL_LAMBDA_BRIDGE=true  -> routes boto3.client('lambda').invoke(...) to local Python/Node Lambdas
  - STORAGE_PROVIDER=local    -> routes boto3.client('s3') get_object/put_object to ./s3-assets/
"""

import json
import os
import subprocess
from decimal import Decimal
from pathlib import Path

import boto3

REPO_ROOT = Path(__file__).resolve().parents[3]
TABLE_SCHEMAS = json.loads((REPO_ROOT / "shared" / "runtime" / "table-schemas.json").read_text())

_PG_CONN = None


def get_pg_conn():
    global _PG_CONN
    import psycopg2
    if _PG_CONN is None or _PG_CONN.closed:
        _PG_CONN = psycopg2.connect(os.environ["DATABASE_URL"], sslmode="require")
        _PG_CONN.autocommit = True
    return _PG_CONN


def _json_default(o):
    if isinstance(o, Decimal):
        return int(o) if o % 1 == 0 else float(o)
    raise TypeError(f"Object of type {type(o).__name__} is not JSON serializable")


class SupabaseDynamoTable:
    def __init__(self, table_name):
        if table_name not in TABLE_SCHEMAS:
            raise ValueError(f"Unknown table '{table_name}' in table-schemas.json")
        self.table_name = table_name
        self.schema = TABLE_SCHEMAS[table_name]
        self.pk = self.schema["pk"]
        self.sk = self.schema["sk"]

    def get_item(self, Key, **kwargs):
        conn = get_pg_conn()
        with conn.cursor() as cur:
            if self.sk:
                cur.execute(
                    f'SELECT data FROM "{self.table_name}" WHERE "{self.pk}" = %s AND "{self.sk}" = %s LIMIT 1',
                    (str(Key[self.pk]), str(Key[self.sk])),
                )
            else:
                cur.execute(
                    f'SELECT data FROM "{self.table_name}" WHERE "{self.pk}" = %s LIMIT 1',
                    (str(Key[self.pk]),),
                )
            row = cur.fetchone()
            return {"Item": row[0]} if row else {}

    def put_item(self, Item, **kwargs):
        conn = get_pg_conn()
        pk_val = str(Item[self.pk])
        sk_val = str(Item.get(self.sk, "")) if self.sk else None
        payload = json.dumps(Item, default=_json_default)
        with conn.cursor() as cur:
            if self.sk:
                cur.execute(
                    f'''INSERT INTO "{self.table_name}" ("{self.pk}", "{self.sk}", data, updated_at)
                        VALUES (%s, %s, %s::jsonb, NOW())
                        ON CONFLICT ("{self.pk}", "{self.sk}") DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()''',
                    (pk_val, sk_val, payload),
                )
            else:
                cur.execute(
                    f'''INSERT INTO "{self.table_name}" ("{self.pk}", data, updated_at)
                        VALUES (%s, %s::jsonb, NOW())
                        ON CONFLICT ("{self.pk}") DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()''',
                    (pk_val, payload),
                )
        return {}

    def update_item(self, Key, UpdateExpression="", ExpressionAttributeNames=None, ExpressionAttributeValues=None, **kwargs):
        existing = self.get_item(Key).get("Item") or dict(Key)
        names = ExpressionAttributeNames or {}
        vals = ExpressionAttributeValues or {}
        if UpdateExpression.strip().upper().startswith("SET "):
            body = UpdateExpression.strip()[4:]
            for assign in body.split(","):
                if "=" not in assign:
                    continue
                lhs, rhs = [x.strip() for x in assign.split("=", 1)]
                col = names.get(lhs, lhs)
                if rhs in vals:
                    existing[col] = vals[rhs]
        self.put_item(existing)
        return {"Attributes": existing}

    def query(self, KeyConditionExpression=None, ScanIndexForward=True, Limit=None, **kwargs):
        conn = get_pg_conn()
        pk_val = None
        # Handle boto3.dynamodb.conditions.Key("primaryKey").eq(val)
        if KeyConditionExpression is not None and hasattr(KeyConditionExpression, "get_expression"):
            expr = KeyConditionExpression.get_expression()
            values = expr.get("values", ())
            for v in values:
                if not hasattr(v, "name"):
                    pk_val = str(v)
                    break
        elif isinstance(KeyConditionExpression, str):
            vals = kwargs.get("ExpressionAttributeValues") or {}
            if vals:
                pk_val = str(next(iter(vals.values())))

        order_dir = "ASC" if ScanIndexForward else "DESC"
        order_col = f'"{self.sk}"' if self.sk else "updated_at"
        with conn.cursor() as cur:
            if pk_val is not None:
                cur.execute(
                    f'SELECT data FROM "{self.table_name}" WHERE "{self.pk}" = %s ORDER BY {order_col} {order_dir}',
                    (pk_val,),
                )
            else:
                cur.execute(f'SELECT data FROM "{self.table_name}" ORDER BY {order_col} {order_dir}')
            items = [r[0] for r in cur.fetchall()]
        if Limit:
            items = items[: int(Limit)]
        return {"Items": items, "Count": len(items)}

    def scan(self, Limit=None, **kwargs):
        conn = get_pg_conn()
        with conn.cursor() as cur:
            cur.execute(f'SELECT data FROM "{self.table_name}"')
            items = [r[0] for r in cur.fetchall()]
        if Limit:
            items = items[: int(Limit)]
        return {"Items": items, "Count": len(items)}


class SupabaseDynamoResource:
    def Table(self, name):
        return SupabaseDynamoTable(name)


class LocalS3Body:
    def __init__(self, data: bytes):
        self._data = data

    def read(self):
        return self._data


class LocalS3Client:
    def get_object(self, Bucket, Key, **kwargs):
        p = REPO_ROOT / "s3-assets" / Bucket / Key
        if not p.exists():
            raise FileNotFoundError(f"Local S3 object not found: {p}")
        return {"Body": LocalS3Body(p.read_bytes())}

    def put_object(self, Bucket, Key, Body, **kwargs):
        p = REPO_ROOT / "s3-assets" / Bucket / Key
        p.parent.mkdir(parents=True, exist_ok=True)
        if isinstance(Body, str):
            p.write_text(Body, encoding="utf-8")
        else:
            p.write_bytes(Body)
        return {"ETag": '"local"'}


class LocalLambdaResponsePayload:
    def __init__(self, data: bytes):
        self._data = data

    def read(self):
        return self._data


class LocalLambdaClient:
    def invoke(self, FunctionName, Payload=b"{}", InvocationType="RequestResponse", **kwargs):
        fn_name = str(FunctionName).split(":")[-1]
        payload_str = Payload.decode("utf-8") if isinstance(Payload, (bytes, bytearray)) else str(Payload)
        node_script = (
            "require('./shared/runtime/node/aws-shims').installShims();"
            "const { invokeLocalLambda } = require('./shared/runtime/node/aws-shims');"
            "const input = JSON.parse(process.argv[2]);"
            "invokeLocalLambda(process.argv[1], input).then(r => { console.log(JSON.stringify(r)); }).catch(e => { console.error(e); process.exit(1); });"
        )
        proc = subprocess.run(
            ["node", "-e", node_script, fn_name, payload_str],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            timeout=120,
        )
        if proc.returncode != 0:
            raise RuntimeError(f"Local lambda invoke {fn_name} failed: {proc.stderr or proc.stdout}")
        last_line = proc.stdout.strip().splitlines()[-1]
        return {"StatusCode": 200, "Payload": LocalLambdaResponsePayload(last_line.encode("utf-8"))}


_REAL_RESOURCE = boto3.resource
_REAL_CLIENT = boto3.client


def install_shims():
    def patched_resource(service_name, *args, **kwargs):
        if service_name == "dynamodb" and os.environ.get("DB_PROVIDER") == "supabase":
            return SupabaseDynamoResource()
        return _REAL_RESOURCE(service_name, *args, **kwargs)

    def patched_client(service_name, *args, **kwargs):
        if service_name == "s3" and os.environ.get("STORAGE_PROVIDER") == "local":
            return LocalS3Client()
        if service_name == "lambda" and os.environ.get("LOCAL_LAMBDA_BRIDGE") == "true":
            return LocalLambdaClient()
        return _REAL_CLIENT(service_name, *args, **kwargs)

    boto3.resource = patched_resource
    boto3.client = patched_client
