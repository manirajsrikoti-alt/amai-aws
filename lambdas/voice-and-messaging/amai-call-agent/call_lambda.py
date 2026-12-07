import json
from call_agent import CallAgent

def lambda_handler(event, context):
    agent = CallAgent()
    result = agent.handle(
        business_info=event.get('business_info', {}),
        user_id=event.get('user_id', 'session_unknown')
    )
    return {
        'statusCode': 200,
        'headers': {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*'
        },
        'body': json.dumps(result)
    }
