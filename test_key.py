import os, requests
from dotenv import load_dotenv

load_dotenv()

key = os.getenv("OPENROUTER_API_KEY")
model = os.getenv("OPENROUTER_MODEL")
print("Key found:", bool(key))
print("Model:", model)

r = requests.post(
    "https://openrouter.ai/api/v1/chat/completions",
    headers={"Authorization": f"Bearer {key}"},
    json={
        "model": model,
        "messages": [{"role": "user", "content": "Say hello in one line."}],
    },
    timeout=120,
)
print("Status:", r.status_code)
data = r.json()
if "choices" in data:
    print("Reply:", data["choices"][0]["message"]["content"])
else:
    print("Error:", data)