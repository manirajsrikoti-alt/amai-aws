const { BedrockRuntimeClient, InvokeModelCommand } = require("@aws-sdk/client-bedrock-runtime");
const { DynamoDBClient, GetItemCommand } = require("@aws-sdk/client-dynamodb");

const bedrock = new BedrockRuntimeClient({ region: "us-east-1" });
const dynamodb = new DynamoDBClient({ region: "us-east-1" });

exports.handler = async (event) => {
    console.log("📞 Phone Call Lambda triggered:", JSON.stringify(event));

    // ============================================================
    // 1. EXTRACT INPUT
    // ============================================================
    const phoneNumber = event.phoneNumber || event.primaryKey;
    const sessionId = event.sessionId || "current";
    const language = event.language || "english";
    const action = event.action || "phoneCall";

    if (!phoneNumber) {
        return {
            statusCode: 400,
            body: JSON.stringify({ error: "Phone number required" })
        };
    }

    // ============================================================
    // 2. FETCH USER DATA FROM amai-memory
    // ============================================================
    let userData = null;

    try {
        const getCommand = new GetItemCommand({
            TableName: "amai-memory",
            Key: {
                "primaryKey": { S: phoneNumber },
                "timestamp": { S: sessionId }
            }
        });
        const result = await dynamodb.send(getCommand);

        if (result.Item) {
            // Try to get businessInfo from the item
            if (result.Item.businessInfo) {
                userData = JSON.parse(result.Item.businessInfo.S);
            } else {
                // Fallback: try collectedAnswers (old format)
                userData = JSON.parse(result.Item.collectedAnswers.S);
            }
            console.log("✅ Retrieved user data:", JSON.stringify(userData));
        } else {
            console.log("❌ No data found for:", phoneNumber);
            return {
                statusCode: 404,
                body: JSON.stringify({
                    error: "No conversation data found",
                    phoneNumber: phoneNumber
                })
            };
        }
    } catch (err) {
        console.error("DynamoDB error:", err);
        return {
            statusCode: 500,
            body: JSON.stringify({ error: "Database error: " + err.message })
        };
    }

    // ============================================================
    // 3. GENERATE CALL SCRIPT
    // ============================================================
    const businessName = userData.business_name || userData["business name"] || "your business";
    const products = userData.products || userData["products or services"] || "your products";
    const city = userData.city || "your city";
    const budget = userData.budget || userData["monthly marketing budget in rupees"] || "your budget";
    const goal = userData.goal || userData["main business goal"] || "your goal";
    const competitors = userData.competitors || userData["main competitors"] || "your competitors";
    const usp = userData.usp || userData["what makes them different"] || "your USP";
    const phoneLast4 = userData.phone ? userData.phone.slice(-4) : "XXXX";

    const prompt = `You are Lakshmi, a warm receptionist at AMAI. You know this business:
Business: ${businessName}, Products: ${products}, City: ${city}, Budget: ${budget}, Goal: ${goal}, Competitors: ${competitors}, USP: ${usp}

Call flow:
1. "Hello, this is Lakshmi from AMAI. Am I speaking with the owner of ${businessName}?"
2. "Great. You serve ${products}, located in ${city}, right?"
3. "And your budget is ${budget}, goal is ${goal}, competitors are ${competitors}, and what makes you different is ${usp}. Correct?"
4. Pitch the solution and close with the ₹99 trial offer.
5. "I'm sending a payment link to your WhatsApp ending with ${phoneLast4}."

Respond in ${language}. Be warm and natural.`;

    const command = new InvokeModelCommand({
        modelId: "amazon.nova-lite-v1:0",
        body: JSON.stringify({
            messages: [{ role: "user", content: [{ text: prompt }] }],
            inferenceConfig: { max_new_tokens: 500, temperature: 0.7 }
        }),
        contentType: "application/json",
        accept: "application/json"
    });

    try {
        const response = await bedrock.send(command);
        const responseBody = JSON.parse(new TextDecoder().decode(response.body));
        const aiResponse = responseBody.output?.message?.content?.[0]?.text || "Hello, this is Lakshmi from AMAI.";

        return {
            statusCode: 200,
            body: JSON.stringify({
                success: true,
                phoneNumber: phoneNumber,
                script: aiResponse,
                userData: userData
            })
        };
    } catch (error) {
        console.error("Bedrock error:", error);
        return {
            statusCode: 500,
            body: JSON.stringify({ error: error.message })
        };
    }
};