
export default {
    async fetch(request, env) {
        const url = new URL(request.url);

        // Проверка работы Worker и наличия Gemini-секрета
        if (url.pathname === "/api/health") {
            return Response.json({
                status: "online",
                project: "Kagebozhu",
                version: "0.2.0",
                aiConfigured: Boolean(env.GEMINI_API_KEY),
                message: env.GEMINI_API_KEY
                    ? "Жмых готов к работе"
                    : "Не найден секрет GEMINI_API_KEY"
            });
        }

        // Тестовый чат Жмыха
        if (url.pathname === "/api/zhmykh" && request.method === "POST") {
            if (!env.GEMINI_API_KEY) {
                return Response.json(
                    { error: "На сервере не настроен GEMINI_API_KEY." },
                    { status: 503 }
                );
            }

            let body;
            try {
                body = await request.json();
            } catch {
                return Response.json(
                    { error: "Некорректный JSON-запрос." },
                    { status: 400 }
                );
            }

            const message = typeof body.message === "string"
                ? body.message.trim()
                : "";

            if (!message) {
                return Response.json(
                    { error: "Напиши сообщение для Жмыха." },
                    { status: 400 }
                );
            }

            if (message.length > 4000) {
                return Response.json(
                    { error: "Сообщение слишком длинное. Максимум 4 000 символов." },
                    { status: 413 }
                );
            }

            const history = Array.isArray(body.history)
                ? body.history.slice(-8)
                : [];

            const contents = [];

            for (const item of history) {
                if (
                    !item ||
                    !["user", "model"].includes(item.role) ||
                    typeof item.text !== "string"
                ) continue;

                const text = item.text.trim().slice(0, 4000);

                if (text) {
                    contents.push({
                        role: item.role,
                        parts: [{ text }]
                    });
                }
            }

            contents.push({
                role: "user",
                parts: [{ text: message }]
            });

            const model = "gemini-2.5-flash";

            const endpoint =
                `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(env.GEMINI_API_KEY)}`;

            try {
                const aiResponse = await fetch(endpoint, {
                    method: "POST",
                    headers: {
                        "Content-Type": "application/json"
                    },
                    body: JSON.stringify({
                        systemInstruction: {
                            parts: [{
                                text: "Ты — Жмых, дружелюбный, умный ИИ-помощник на сайте Kagebozhu. Отвечай на русском, если пользователь пишет по-русски. Понимай свободные запросы, отвечай естественно, полезно и без лишней воды. Твоя основная специализация — музыка: подбор песен и плейлистов, музыкальные рекомендации, исполнители, настроение и звучание. Если просят конкретные песни или плейлисты, предлагай реальные названия и исполнителей, но не выдумывай ссылки Spotify и не утверждай, что проверил каталог: поиск по Spotify ещё не подключён. Если запрос не музыкальный — всё равно постарайся помочь как обычный универсальный ассистент. Не заявляй, что выполнил действия во внешних сервисах."
                            }]
                        },
                        contents,
                        generationConfig: {
                            temperature: 0.75,
                            maxOutputTokens: 1200
                        }
                    })
                });

                const result = await aiResponse.json().catch(() => ({}));

                if (!aiResponse.ok) {
                    const errorMessage =
                        result?.error?.message ||
                        `Gemini API вернул ошибку ${aiResponse.status}.`;

                    const status = aiResponse.status === 429
                        ? 429
                        : 502;

                    return Response.json(
                        { error: errorMessage },
                        { status }
                    );
                }

                const reply = (
                    result?.candidates?.[0]?.content?.parts || []
                )
                    .map(part => part.text || "")
                    .join("\n")
                    .trim();

                if (!reply) {
                    return Response.json(
                        {
                            error: "Gemini не вернул текстовый ответ. Попробуй другой запрос."
                        },
                        { status: 502 }
                    );
                }

                return Response.json({
                    reply,
                    model
                });

            } catch (error) {
                return Response.json(
                    {
                        error: "Не удалось связаться с Gemini. Проверь соединение Worker."
                    },
                    { status: 502 }
                );
            }
        }

        // Неизвестные API-маршруты
        if (url.pathname.startsWith("/api/")) {
            return Response.json(
                {
                    error: "API endpoint not found",
                    path: url.pathname
                },
                { status: 404 }
            );
        }

        // Отдача HTML, CSS, JS и других файлов
        return env.ASSETS.fetch(request);
    }
};
