import json
from pdf_agent import PDFAgent

def lambda_handler(event, context):
    agent = PDFAgent()
    result = agent.handle(
        business_info=event.get('business_info', {}),
        user_id=event.get('user_id', 'session_unknown'),
        rag_data=event.get('rag_data', {})
    )
    return {
        'statusCode': 200,
        'headers': {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*'
        },
        'body': json.dumps(result)
    }
