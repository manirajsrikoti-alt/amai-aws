import json
import boto3

lambda_client = boto3.client('lambda')
bedrock = boto3.client('bedrock-runtime', region_name='us-east-1')

class PDFAgent:
    """Generates personalized marketing PDFs"""
    
    def __init__(self):
        self.name = "pdf_agent"
    
    def handle(self, business_info: dict, user_id: str, rag_data: dict = None):
        """Generate PDF strategy"""
        
        # 1. Decide PDF strategy
        strategy = self.decide_strategy(business_info, rag_data)
        
        # 2. Generate PDF
        pdf_result = self.generate_pdf(business_info, user_id, strategy)
        
        return {
            "action": "pdf_ready",
            "pdf_url": pdf_result.get('pdf_url'),
            "strategy": strategy,
            "response": "Your strategy PDF is ready!"
        }
    
    def decide_strategy(self, business_info, rag_data):
        prompt = f"""
Decide PDF strategy for this business:

Business: {business_info.get('business_name', 'Unknown')}
Budget: {business_info.get('budget', 'Unknown')}
Goal: {business_info.get('goal', 'Unknown')}
City: {business_info.get('city', 'Unknown')}
RAG Data: {json.dumps(rag_data or {})}

Return JSON: {{"type": "comprehensive", "sections": ["overview", "strategy", "timeline"], "include_competitors": true}}
"""
        response = bedrock.invoke_model(
            modelId='amazon.nova-micro-v1:0',
            body=json.dumps({
                'messages': [{'role': 'user', 'content': [{'text': prompt}]}],
                'inferenceConfig': {'max_new_tokens': 150, 'temperature': 0.7}
            })
        )
        result = json.loads(response['body'].read())
        text = result['output']['message']['content'][0]['text']
        
        try:
            return json.loads(text)
        except:
            return {"type": "comprehensive", "sections": ["overview", "strategy"]}
    
    def generate_pdf(self, business_info, user_id, strategy):
        try:
            enhanced_info = {**business_info, 'strategy': strategy}
            response = lambda_client.invoke(
                FunctionName='amai-chat-v2',
                Payload=json.dumps({
                    'action': 'generate_pdf_only',
                    'business_info': enhanced_info,
                    'phone': user_id
                })
            )
            result = json.loads(response['Payload'].read())
            return {'pdf_url': result.get('pdf_url'), 'success': True}
        except Exception as e:
            return {'error': str(e), 'success': False}
