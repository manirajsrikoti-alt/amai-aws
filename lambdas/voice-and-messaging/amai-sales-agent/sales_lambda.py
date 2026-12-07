import json
from sales_agent import SalesAgent

def lambda_handler(event, context):
    agent = SalesAgent()
    result = agent.handle(
        user_message=event.get('message', ''),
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
