
export default {
    async fetch(request, env) {
        const url = new URL(request.url);

        // Проверка работы сервера
        if (url.pathname === "/api/health") {
            return Response.json({
                status: "online",
                project: "Kagebozhu",
                version: "0.1.0",
                message: "Server is running"
            });
        }

        // API аккаунтов и Spotify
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
