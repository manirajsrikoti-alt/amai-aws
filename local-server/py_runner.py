import importlib.util
import json
import os
import sys
from pathlib import Path

# Activate boto3 shims BEFORE importing the Lambda module
import aws_shims
aws_shims.install_shims()


def main():
    fn_dir = sys.argv[1]
    handler_spec = sys.argv[2]  # e.g. lambda_function.lambda_handler
    module_name, func_name = handler_spec.split(".")

    sys.path.insert(0, fn_dir)
    os.chdir(fn_dir)

    raw_input = sys.stdin.read().strip()
    event = json.loads(raw_input) if raw_input else {}

    module_path = Path(fn_dir) / f"{module_name}.py"
    spec = importlib.util.spec_from_file_location(module_name, str(module_path))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    handler_fn = getattr(mod, func_name)
    result = handler_fn(event, {"function_name": Path(fn_dir).name})
    print(json.dumps(result, default=str))


if __name__ == "__main__":
    main()
