# call_agent.py
import json
import os
import boto3
from utils import normalizePhone

lambda_client = boto3.client('lambda')
CALL_LAMBDA = os.environ.get('CALL_LAMBDA', 'amai-chime-call')

class CallAgent:
    """Makes outbound phone calls"""
    
    def handle(self, business_info, user_id):
        try:
            # Normalize phone
            phone = normalizePhone(business_info.get('phone'))
            if not phone:
                return {"success": False, "error": "Invalid phone number"}
            
            # Call chime-call Lambda
            response = lambda_client.invoke(
                FunctionName=CALL_LAMBDA,
                InvocationType='Event',
                Payload=json.dumps({
                    'primaryKey': user_id,
                    'phone': phone,
                    'business': business_info.get('business_name', ''),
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
