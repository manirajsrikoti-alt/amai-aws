"use strict";

const { BedrockRuntimeClient, ConverseCommand } = require("@aws-sdk/client-bedrock-runtime");

const client = new BedrockRuntimeClient({ region: "us-east-1" });

exports.handler = async (event) => {
    try {
        console.log("📥 Event:", JSON.stringify(event));

        const query = event.query || event.message || "test";

        const command = new ConverseCommand({
            modelId: "us.amazon.nova-2-lite-v1:0",
            messages: [
                { role: "user", content: [{ text: query }] }
            ],
            toolConfig: {
                tools: [{
                    systemTool: {
                        name: "nova_grounding"
                    }
                }]
            }
        });

        console.log("🔄 Sending to Nova...");
        const response = await client.send(command);
        console.log("📤 Nova response:", JSON.stringify(response));

        // Safely extract the output
        l// ✅ FIX: Extract clean text from the response
        let cleanResults = "";
        try {
            const content = response.output?.message?.content || [];
            // Extract all text from the content array
            const textParts = content
                .filter(item => item.text)
                .map(item => item.text);
            cleanResults = textParts.join(" ");
        } catch (err) {
            console.error("Error extracting text:", err);
            cleanResults = "No results found";
        }

        return {
            statusCode: 200,
            body: JSON.stringify({
                success: true,
                query: query,
                results: cleanResults,  // ✅ Now clean text, not raw JSON
                source: "nova_grounding"
            })
        };

    } catch (error) {
        console.error("❌ Error:", error.message);
        console.error("Stack:", error.stack);
        return {
            statusCode: 500,
            body: JSON.stringify({
                success: false,
                error: error.message,
                stack: error.stack
            })
        };
    }
};
