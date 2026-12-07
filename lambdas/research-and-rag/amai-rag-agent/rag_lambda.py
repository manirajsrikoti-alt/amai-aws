import json
import boto3

lambda_client = boto3.client('lambda')


class RAGAgent:
    """Fetches market insights"""

    def handle(self, business_info):
        try:
            industry = self.detect_industry(business_info)

            response = lambda_client.invoke(
                FunctionName='amai-rag',
                Payload=json.dumps({
                    'query': f"Marketing strategy for {business_info.get('business_name', 'business')}",
                    'industry': industry,
                    'city': business_info.get('city', 'default'),
                    'user_budget': business_info.get('budget', 15000)
                })
            )
            raw = json.loads(response['Payload'].read())

            # amai-rag returns {statusCode, headers, body: "<json string>"} —
            # unwrap the nested body before reading metrics/response.
            if isinstance(raw, dict) and 'body' in raw and isinstance(raw['body'], str):
                result = json.loads(raw['body'])
            else:
                result = raw

            return {
                "success": True,
                "metrics": result.get('metrics', {}),
                "response": result.get('response', '')
            }
        except Exception as e:
            return {"success": False, "error": str(e)}

    def detect_industry(self, business_info):
        text = f"{business_info.get('products', '')} {business_info.get('business_name', '')}".lower()
        industries = {
            'restaurant': ['restaurant', 'food', 'cafe', 'pizza', 'biryani'],
            'ecommerce': ['ecommerce', 'shop', 'store', 'products'],
            'gym': ['gym', 'fitness', 'workout', 'yoga'],
            'salon': ['salon', 'beauty', 'hair', 'spa']
        }
        for ind, keywords in industries.items():
            if any(kw in text for kw in keywords):
                return ind
        return 'restaurant'


def lambda_handler(event, context):
    agent = RAGAgent()
    result = agent.handle(
        business_info=event.get('business_info', {})
    )
    return {
        'statusCode': 200,
        'headers': {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*'
        },
        'body': json.dumps(result)
    }