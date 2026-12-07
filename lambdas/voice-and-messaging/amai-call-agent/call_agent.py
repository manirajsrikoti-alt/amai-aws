# call_agent.py
import json
import boto3
from utils import normalizePhone

lambda_client = boto3.client('lambda')

class CallAgent:
    """Makes outbound phone calls"""
    
    def handle(self, business_info, user_id):
        try:
            # Normalize phone
            phone = normalizePhone(business_info.get('phone'))
            if not phone:
                return {"success": False, "error": "Invalid phone number"}
            
            # Call omni-call Lambda
            response = lambda_client.invoke(
                FunctionName='',
                InvocationType='Event',
                Payload=json.dumps({
                    'primaryKey': user_id,
                    'userData': business_info
                })
            )
            return {
                "success": True,
                "message": "Call scheduled",
                "phone": phone
            }
        except Exception as e:
            return {"success": False, "error": str(e)}
