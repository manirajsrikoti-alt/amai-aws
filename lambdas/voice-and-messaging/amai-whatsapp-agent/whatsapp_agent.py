# whatsapp_agent.py
import json
import boto3
from utils import normalizePhone

lambda_client = boto3.client('lambda')

class WhatsAppAgent:
    """Sends WhatsApp messages"""
    
    def handle(self, phone, message):
        try:
            # Normalize phone
            phone = normalizePhone(phone)
            if not phone:
                return {"success": False, "error": "Invalid phone number"}
            
            # Call MCP tools
            response = lambda_client.invoke(
                FunctionName='amai-mcp-tools',
                Payload=json.dumps({
                    'tool': 'send_whatsapp',
                    'params': {
                        'phone_number': phone,
                        'message': message
                    }
                })
            )
            result = json.loads(response['Payload'].read())
            return {
                "success": True,
                "result": result
            }
        except Exception as e:
            return {"success": False, "error": str(e)}
