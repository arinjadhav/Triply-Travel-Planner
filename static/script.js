const APP_NAME = "TripPlanner AI";
document.title = `${APP_NAME} — Your next trip starts here`;
document.getElementById("brandName").textContent = APP_NAME.replace(/ AI$/, "");
document.getElementById("footerBrand").textContent = APP_NAME.toUpperCase();

let currentThreadId = localStorage.getItem("travel_thread_id") || null;
let latestAnswerMarkdown = "";

const form = document.getElementById("travelForm");
const input = document.getElementById("userInput");
const sendBtn = document.getElementById("sendBtn");
const btnText = document.getElementById("btnText");
const btnLoader = document.getElementById("btnLoader");
const errorBox = document.getElementById("errorBox");
const activityStatus = document.getElementById("activityStatus");
const resultSection = document.getElementById("resultSection");
const resultBox = document.getElementById("resultBox");
const threadInfo = document.getElementById("threadInfo");
const charCount = document.getElementById("charCount");
const tripMapSection = document.getElementById("tripMapSection");
const tripMapStatus = document.getElementById("tripMapStatus");
const tripMapPlaces = document.getElementById("tripMapPlaces");
let tripMap = null;
let tripMapMarkers = [];

function setPrompt(text) {
    input.value = text;
    updateCharacterCount();
    input.focus();
}

function updateCharacterCount() {
    charCount.textContent = `${input.value.length} / ${input.maxLength}`;
}

function setLoading(isLoading) {
    document.documentElement.classList.toggle("is-generating", isLoading);
    sendBtn.disabled = isLoading;
    input.disabled = isLoading;
    sendBtn.setAttribute("aria-busy", String(isLoading));
    btnText.textContent = isLoading ? "Planning…" : "Build my trip";
    btnLoader.classList.toggle("hidden", !isLoading);
    if (isLoading) {
        activityStatus.textContent = "Generating your travel plan.";
    } else if (activityStatus.textContent === "Generating your travel plan.") {
        activityStatus.textContent = "";
    }
}

function showError(message) {
    errorBox.textContent = message;
    errorBox.classList.remove("hidden");
    errorBox.focus();
}

function hideError() {
    errorBox.classList.add("hidden");
    errorBox.textContent = "";
}

function showResult(answer, threadId) {
    latestAnswerMarkdown = answer;

    if (typeof marked !== "undefined" && typeof DOMPurify !== "undefined") {
        const html = marked.parse(answer, { breaks: true, gfm: true });
        resultBox.innerHTML = DOMPurify.sanitize(html, {
            USE_PROFILES: { html: true },
            FORBID_TAGS: ["style", "iframe", "form", "object", "embed"]
        });
    } else {
        // If a rendering library fails to load, show plain text rather than unsafe HTML.
        resultBox.textContent = answer;
    }

    threadInfo.textContent = threadId ? `Conversation: ${threadId}` : "";
    resultSection.classList.remove("hidden");
    resultSection.classList.remove("is-visible");
    requestAnimationFrame(() => resultSection.classList.add("is-visible"));
    activityStatus.textContent = "Your travel plan is ready.";
    resultSection.scrollIntoView({ behavior: "smooth", block: "start" });
    loadTripMap(answer);
}


async function loadTripMap(answer) {
    tripMapSection.classList.remove("hidden", "map-empty");
    tripMapStatus.textContent = "Loading your route map…";
    tripMapPlaces.replaceChildren();
    tripMapMarkers.forEach((marker) => marker.remove());
    tripMapMarkers = [];

    if (typeof mapboxgl === "undefined") {
        tripMapStatus.textContent = "The map library did not load. Check your connection and refresh.";
        tripMapSection.classList.add("map-empty");
        return;
    }

    try {
        const configResponse = await fetch("/api/map-config");
        const config = await configResponse.json();
        if (!configResponse.ok || !config.success) {
            throw new Error(config.error || "Mapbox is not configured yet.");
        }
        mapboxgl.accessToken = config.access_token;

        tripMapStatus.textContent = "Finding places from your itinerary…";
        const response = await fetch("/api/map-places", {
            method: "POST",
            headers: { "Content-Type": "application/json", "Accept": "application/json" },
            body: JSON.stringify({ answer })
        });
        const data = await response.json();
        if (!response.ok || !data.success) {
            throw new Error(data.error || "Could not find places for this itinerary.");
        }
        if (!data.places.length) {
            tripMapStatus.textContent = "No specific city or sightseeing stops were found in this plan.";
            tripMapSection.classList.add("map-empty");
            return;
        }

        tripMapStatus.textContent = `${data.places.length} stops from your itinerary`;
        if (!tripMap) {
            tripMap = new mapboxgl.Map({
                container: "tripMap",
                style: "mapbox://styles/mapbox/standard",
                center: [data.places[0].lon, data.places[0].lat],
                zoom: 4,
                attributionControl: true,
                cooperativeGestures: true
            });
            tripMap.addControl(new mapboxgl.NavigationControl({ visualizePitch: true }), "top-right");
            tripMap.addControl(new mapboxgl.FullscreenControl(), "top-right");
        }

        tripMapPlaces.replaceChildren();
        const points = data.places.map((place, index) => {
            const point = [place.lon, place.lat];
            const popup = new mapboxgl.Popup({ offset: 18 }).setHTML(`<strong>${escapeHTML(place.name)}</strong>`);
            const marker = new mapboxgl.Marker({ color: "#f4775c" })
                .setLngLat(point)
                .setPopup(popup)
                .addTo(tripMap);
            tripMapMarkers.push(marker);

            const item = document.createElement("li");
            const button = document.createElement("button");
            button.type = "button";
            button.className = "map-stop-button";
            const number = document.createElement("span");
            number.className = "map-stop-number";
            number.textContent = String(index + 1).padStart(2, "0");
            const label = document.createElement("span");
            label.className = "map-stop-name";
            label.textContent = place.name;
            button.append(number, label);
            button.addEventListener("click", () => {
                tripMap.flyTo({ center: point, zoom: Math.max(tripMap.getZoom(), 10), speed: 1.15 });
                marker.togglePopup();
            });
            item.append(button);
            tripMapPlaces.append(item);
            return point;
        });

        const route = {
            type: "Feature",
            properties: {},
            geometry: { type: "LineString", coordinates: points }
        };
        const drawRoute = () => {
            if (tripMap.getSource("trip-route")) {
                tripMap.getSource("trip-route").setData(route);
            } else {
                tripMap.addSource("trip-route", { type: "geojson", data: route });
                tripMap.addLayer({
                    id: "trip-route-line",
                    type: "line",
                    source: "trip-route",
                    layout: { "line-join": "round", "line-cap": "round" },
                    paint: { "line-color": "#14786f", "line-width": 3, "line-opacity": 0.85, "line-dasharray": [2, 2] }
                });
            }
            if (points.length > 1) {
                const bounds = new mapboxgl.LngLatBounds();
                points.forEach((point) => bounds.extend(point));
                tripMap.fitBounds(bounds, { padding: 55, maxZoom: 7, duration: 0 });
            } else {
                tripMap.setCenter(points[0]);
                tripMap.setZoom(10);
            }
        };

        if (tripMap.loaded()) drawRoute();
        else tripMap.once("load", drawRoute);
        window.setTimeout(() => tripMap.resize(), 150);
    } catch (error) {
        tripMapStatus.textContent = error instanceof Error ? error.message : "The map is unavailable right now.";
        tripMapSection.classList.add("map-empty");
    }
}

function escapeHTML(value) {
    return String(value).replace(/[&<>"']/g, (character) => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    })[character]);
}

async function sendMessage() {
    hideError();
    const message = input.value.trim();

    if (!message) {
        showError("Please describe your trip first.");
        input.focus();
        return;
    }

    setLoading(true);

    try {
        const response = await fetch("/api/travel", {
            method: "POST",
            headers: { "Content-Type": "application/json", "Accept": "application/json" },
            body: JSON.stringify({ message, thread_id: currentThreadId })
        });

        let data;
        try {
            data = await response.json();
        } catch {
            throw new Error(`The server returned an unreadable response (HTTP ${response.status}). Please try again.`);
        }

        if (!response.ok || !data.success) {
            throw new Error(data.error || `The request failed (HTTP ${response.status}). Please try again.`);
        }
        if (typeof data.answer !== "string" || !data.answer.trim()) {
            throw new Error("The server returned an empty travel plan. Please try again.");
        }

        currentThreadId = data.thread_id || null;
        if (currentThreadId) {
            localStorage.setItem("travel_thread_id", currentThreadId);
        }
        showResult(data.answer, currentThreadId);
    } catch (error) {
        showError(error instanceof Error ? error.message : "Something went wrong. Please try again.");
    } finally {
        setLoading(false);
    }
}

async function copyResult() {
    const text = resultBox.innerText.trim();
    if (!text) return;

    try {
        await navigator.clipboard.writeText(text);
        const copyBtn = document.getElementById("copyBtn");
        const oldText = copyBtn.textContent;
        copyBtn.textContent = "Copied";
        activityStatus.textContent = "Travel plan copied to clipboard.";
        window.setTimeout(() => { copyBtn.textContent = oldText; }, 1400);
    } catch {
        showError("Could not copy the plan. Check clipboard permissions and try again.");
    }
}

function downloadPDF() {
    if (!latestAnswerMarkdown) {
        showError("Generate a travel plan before downloading a PDF.");
        return;
    }

    // Use the browser's print engine so the PDF keeps real text and clean page breaks.
    window.print();
}

form.addEventListener("submit", (event) => {
    event.preventDefault();
    sendMessage();
});

document.querySelectorAll(".quick-prompts [data-prompt]").forEach((button) => {
    button.addEventListener("click", () => setPrompt(button.dataset.prompt));
});

document.getElementById("copyBtn").addEventListener("click", copyResult);
document.getElementById("downloadBtn").addEventListener("click", downloadPDF);
input.addEventListener("input", updateCharacterCount);
document.addEventListener("keydown", (event) => {
    if (!sendBtn.disabled && (event.metaKey || event.ctrlKey) && event.key === "Enter") {
        event.preventDefault();
        sendMessage();
    }
});

updateCharacterCount();
