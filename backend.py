import os
import re
import json
import requests
import certifi
from dotenv import load_dotenv

load_dotenv()

os.environ["SSL_CERT_FILE"] = certifi.where()
os.environ["REQUESTS_CA_BUNDLE"] = certifi.where()

from typing import TypedDict, Annotated
import operator
import uuid

import psycopg
from psycopg.rows import dict_row

from langgraph.graph import StateGraph, START, END
from langgraph.checkpoint.postgres import PostgresSaver
from langchain_core.messages import (
    AnyMessage,
    HumanMessage,
    AIMessage,
    SystemMessage,
)
from langchain_groq import ChatGroq
from tools.tavily_tool import tavily_search
from tools.flight_tool import search_flights


def get_database_url():
    database_url = os.getenv("DATABASE_URL")

    if not database_url:
        raise ValueError(
            "DATABASE_URL is missing. Please add your Render PostgreSQL External Database URL to .env"
        )

    if "sslmode=" not in database_url:
        separator = "&" if "?" in database_url else "?"
        database_url = f"{database_url}{separator}sslmode=require"

    return database_url



GROQ_API_KEY = os.getenv("GROQ_API_KEY")
if not GROQ_API_KEY:
    raise ValueError("GROQ_API_KEY is missing. Please add it to your .env file.")


# =========================
# LLM
# =========================

llm = ChatGroq(
    model="openai/gpt-oss-120b",
    api_key=GROQ_API_KEY
)


# =========================
# State
# =========================

class TravelState(TypedDict):
    messages: Annotated[list[AnyMessage], operator.add]
    user_query: str
    flight_results: str
    hotel_results: str
    itinerary: str
    llm_calls: int


def markdown_tables_to_bullets(text: str) -> str:
    """Convert Markdown tables in model output to readable bullet lists."""
    lines = text.splitlines()
    output = []
    index = 0

    def cells(line: str) -> list[str]:
        return [cell.strip() for cell in line.strip().strip("|").split("|")]

    def is_table_row(line: str) -> bool:
        stripped = line.strip()
        return stripped.startswith("|") and stripped.endswith("|") and stripped.count("|") >= 2

    def is_separator(line: str) -> bool:
        return all(
            re.fullmatch(r":?-{3,}:?", cell.replace(" ", ""))
            for cell in cells(line)
        )

    while index < len(lines):
        if index + 1 < len(lines) and is_table_row(lines[index]) and is_table_row(lines[index + 1]) and is_separator(lines[index + 1]):
            headers = cells(lines[index])
            index += 2
            while index < len(lines) and is_table_row(lines[index]):
                values = cells(lines[index])
                details = [
                    f"{header}: {value}"
                    for header, value in zip(headers, values)
                    if header and value
                ]
                if details:
                    output.append("- " + "; ".join(details))
                index += 1
            continue

        output.append(lines[index])
        index += 1

    return "\n".join(output)


# =========================
# Flight Agent
# =========================

def flight_agent(state: TravelState):
    query = state["user_query"]
    flight_data = search_flights(query)

    return {
        "flight_results": flight_data,
        "messages": [
            AIMessage(content="Flight results fetched.")
        ],
    }



# =========================
# Hotel Agent
# =========================

def hotel_agent(state: TravelState):
    query = f"Best hotels for {state['user_query']}"
    hotel_results = tavily_search(query)

    return {
        "hotel_results": hotel_results,
        "messages": [
            AIMessage(content="Hotel information fetched.")
        ],
    }




# =========================
# Itinerary Agent
# =========================

def itinerary_agent(state: TravelState):
    prompt = f"""
Create the complete final travel plan for the user.

User Request:
{state['user_query']}

Flight Results:
{state['flight_results']}

Hotel Results:
{state['hotel_results']}

Use these sections:
1. Trip Summary
2. Flight Information
3. Hotel Suggestions
4. Day-by-Day Itinerary
5. Estimated Budget
6. Final Recommendations

Formatting requirements:
- Do not use Markdown tables; use headings, short paragraphs, and bullet points.
- Give exactly one travel plan, not multiple alternatives.
- Match the requested trip length exactly. If the user asks for 7 days, include Day 1 through Day 7 only; do not add Day 0 or an extra day.
- If the user did not provide dates, use day numbers only and do not invent calendar dates.
- Use one budget currency consistently. If the request does not identify a currency, state the assumption clearly.
- Use only flight details supplied by the flight results. If a route, return flight, or price is missing, say it is unavailable instead of inventing one.
- Do not invent hotel rates or availability; label any estimate and its assumption.
- Keep the response detailed, practical, and useful for real travel planning.
"""

    response = llm.invoke([
        SystemMessage(content="You are a professional AI travel planner."),
        HumanMessage(content=prompt)
    ])

    formatted_response = markdown_tables_to_bullets(response.content)

    return {
        "itinerary": formatted_response,
        "messages": [AIMessage(content="Detailed travel plan generated.")],
        "llm_calls": state.get("llm_calls", 0) + 1
    }



# =========================
# Final Response Agent
# =========================

def final_agent(state: TravelState):
    """Expose the detailed plan as the final assistant response without another LLM call."""
    return {
        "messages": [AIMessage(content=state["itinerary"])],
        "llm_calls": state.get("llm_calls", 0)
    }


def get_trip_map_places(answer: str) -> list[dict]:
    """Find itinerary stops and geocode them for the Mapbox map in this request."""
    token = os.getenv("MAPBOX_ACCESS_TOKEN", "").strip()
    if not token.startswith("pk."):
        raise ValueError("A Mapbox public access token is required to locate itinerary stops.")

    extraction = llm.invoke([
        SystemMessage(content=(
            "Extract the distinct cities and towns where the trip stays or visits "
            "in this travel itinerary. Return only a JSON array with up to 7 objects, each having "
            "name and query string fields. Keep itinerary order. Make query specific with city/country "
            "when available. Do not include hotels, generic regions, or places that are only mentioned "
            "as alternatives. If no clear stops exist, return []."
        )),
        HumanMessage(content=answer[:18000]),
    ])
    raw = str(extraction.content).strip()
    match = re.search(r"\[.*\]", raw, flags=re.DOTALL)
    if not match:
        return []
    try:
        candidates = json.loads(match.group(0))
    except json.JSONDecodeError:
        return []
    if not isinstance(candidates, list):
        return []

    places = []
    seen = set()
    for item in candidates[:7]:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name", "")).strip()[:100]
        query = str(item.get("query", name)).strip()[:180]
        key = query.casefold()
        if not name or not query or key in seen:
            continue
        seen.add(key)

        try:
            response = requests.get(
                "https://api.mapbox.com/search/geocode/v6/forward",
                params={
                    "q": query,
                    "access_token": token,
                    "autocomplete": "false",
                    "limit": 1,
                },
                timeout=10,
            )
            response.raise_for_status()
            results = response.json().get("features", [])
        except (requests.RequestException, ValueError):
            continue

        if not results:
            continue
        try:
            longitude, latitude = results[0]["geometry"]["coordinates"]
            place = {"name": name, "query": query, "lat": float(latitude), "lon": float(longitude)}
        except (KeyError, TypeError, ValueError):
            continue
        places.append(place)
    return places


# =========================
# Build Graph
# =========================

graph = StateGraph(TravelState)

graph.add_node("flight_agent", flight_agent)
graph.add_node("hotel_agent", hotel_agent)
graph.add_node("itinerary_agent", itinerary_agent)
graph.add_node("final_agent", final_agent)

graph.add_edge(START, "flight_agent")
graph.add_edge("flight_agent", "hotel_agent")
graph.add_edge("hotel_agent", "itinerary_agent")
graph.add_edge("itinerary_agent", "final_agent")
graph.add_edge("final_agent", END)


# =========================
# PostgreSQL Checkpointer
# =========================
DATABASE_URL = get_database_url()

_conn = psycopg.connect(
    DATABASE_URL,
    autocommit=True,
    row_factory=dict_row
)

checkpointer = PostgresSaver(_conn)
checkpointer.setup()

travel_graph = graph.compile(checkpointer=checkpointer)



# =========================
# Function for FastAPI
# =========================

def run_travel_agent(user_input: str, thread_id: str | None = None):
    if not thread_id:
        thread_id = f"user_{uuid.uuid4().hex}"

    config = {
        "configurable": {
            "thread_id": thread_id
        }
    }

    result = travel_graph.invoke(
        {
            "messages": [
                HumanMessage(content=user_input)
            ],
            "user_query": user_input,
            "flight_results": "",
            "hotel_results": "",
            "itinerary": "",
            "llm_calls": 0
        },
        config=config
    )

    final_answer = result["messages"][-1].content

    return {
        "thread_id": thread_id,
        "answer": final_answer,
        "flight_results": result.get("flight_results", ""),
        "hotel_results": result.get("hotel_results", ""),
        "itinerary": result.get("itinerary", ""),
        "llm_calls": result.get("llm_calls", 0),
    }