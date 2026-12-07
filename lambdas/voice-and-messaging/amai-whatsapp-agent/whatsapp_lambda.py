import json
from whatsapp_agent import WhatsAppAgent

def lambda_handler(event, context):
    agent = WhatsAppAgent()
    result = agent.handle(
        phone=event.get('phone', ''),
        message=event.get('message', '')
    )
    return {
        'statusCode': 200,
        'headers': {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*'
        },
        'body': json.dumps(result)
    }
