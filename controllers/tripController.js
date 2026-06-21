const Trip = require("../models/Trip");
const dotenv = require("dotenv");

dotenv.config();

// ---------------------------------------------------------------------------
// Exponential backoff executor for external API resilience
// Retries up to `retries` times with progressive delays (1s, 2s, 4s, 8s, 16s)
// ---------------------------------------------------------------------------
async function fetchWithRetry(url, options, retries = 5, delay = 1000) {
  try {
    const response = await fetch(url, options);
    if (!response.ok) {
      if (response.status === 429 && retries > 0) {
        await new Promise((resolve) => setTimeout(resolve, delay));
        return fetchWithRetry(url, options, retries - 1, delay * 2);
      }
      const errBody = await response.text().catch(() => "");
      throw new Error(
        `External API Error: Status Code ${response.status} ${errBody}`,
      );
    }
    return await response.json();
  } catch (error) {
    if (retries > 0) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      return fetchWithRetry(url, options, retries - 1, delay * 2);
    }
    throw error;
  }
}

async function callGemini(prompt) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not configured on the server.");
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`;

  const requestPayload = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      responseMimeType: "application/json",
    },
  };

  const data = await fetchWithRetry(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(requestPayload),
  });

  const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) {
    throw new Error("Could not extract generation data from Gemini response.");
  }

  return JSON.parse(text);
}

// ---------------------------------------------------------------------------
// POST /api/trips/generate  -> create a brand new AI-generated trip
// ---------------------------------------------------------------------------
exports.generateNewTrip = async (req, res) => {
  const { destination, durationDays, budgetTier, interests = [] } = req.body;
  const userId = req.user.id;

  if (!destination || !durationDays || !budgetTier) {
    return res.status(400).json({
      message: "destination, durationDays, and budgetTier are required.",
    });
  }

  const prompt = `
    Create a detailed travel plan for a ${durationDays}-day trip to ${destination}.
    Budget preference is ${budgetTier}. Interests are: ${interests.join(", ") || "general sightseeing"}.

    Also act as a packing specialist: generate a packing checklist divided conceptually into
    "Crucial Travel Documents", "Activity-Specific Equipment" (based on planned activities),
    and "Climate Wear" (based on the destination's typical climate for a near-term trip).

    You must output ONLY a valid JSON object matching this structure, and nothing else:
    {
      "itinerary": [
        {
          "dayNumber": 1,
          "activities": [
            { "title": "Activity name", "description": "Brief text details", "estimatedCostUSD": 20, "timeOfDay": "Morning" }
          ]
        }
      ],
      "hotels": [
        { "name": "Recommended Hotel", "tier": "Budget", "estimatedCostNightUSD": 85, "rating": "4.5/5" }
      ],
      "estimatedBudget": {
        "transport": 120,
        "accommodation": 300,
        "food": 150,
        "activities": 100,
        "total": 670
      },
      "packingList": [
        { "item": "Passport", "category": "Documents", "isPacked": false }
      ]
    }
    Make sure estimates match typical realistic local rates for the specified budgetTier.
    "category" in packingList must be one of: "Documents", "Clothing", "Gear", "Other".
    "timeOfDay" in activities must be one of: "Morning", "Afternoon", "Evening".
  `;

  try {
    const aiResult = await callGemini(prompt);

    const newTrip = await Trip.create({
      userId,
      destination,
      durationDays,
      budgetTier,
      interests,
      itinerary: aiResult.itinerary || [],
      hotels: aiResult.hotels || [],
      estimatedBudget: aiResult.estimatedBudget || {},
      packingList: aiResult.packingList || [],
    });

    return res.status(201).json(newTrip);
  } catch (error) {
    console.error("Critical AI Generation Error:", error);
    return res.status(500).json({
      message:
        "Fail-safe: API encountered an error processing your trip. Please try again.",
    });
  }
};

// ---------------------------------------------------------------------------
// GET /api/trips -> list all trips owned by the authenticated user
// ---------------------------------------------------------------------------
exports.getUserTrips = async (req, res) => {
  try {
    const trips = await Trip.find({ userId: req.user.id }).sort({
      createdAt: -1,
    });
    return res.status(200).json(trips);
  } catch (error) {
    console.error("Get Trips Error:", error);
    return res.status(500).json({ message: "Server error fetching trips." });
  }
};

// ---------------------------------------------------------------------------
// GET /api/trips/:id -> fetch a single trip (must belong to the user)
// ---------------------------------------------------------------------------
exports.getTripById = async (req, res) => {
  try {
    const trip = await Trip.findOne({
      _id: req.params.id,
      userId: req.user.id,
    });
    if (!trip) return res.status(404).json({ message: "Trip not found." });
    return res.status(200).json(trip);
  } catch (error) {
    console.error("Get Trip Error:", error);
    return res.status(500).json({ message: "Server error fetching trip." });
  }
};

// ---------------------------------------------------------------------------
// PUT /api/trips/:id -> generic partial update (itinerary, packingList, etc.)
// Used by the dashboard for adding activities and toggling packing items.
// Always scoped to req.user.id so users can never touch each other's trips.
// ---------------------------------------------------------------------------
exports.updateTrip = async (req, res) => {
  try {
    const allowedFields = [
      "itinerary",
      "packingList",
      "hotels",
      "estimatedBudget",
      "destination",
      "durationDays",
      "budgetTier",
      "interests",
    ];
    const updates = {};
    for (const field of allowedFields) {
      if (req.body[field] !== undefined) updates[field] = req.body[field];
    }

    const trip = await Trip.findOneAndUpdate(
      { _id: req.params.id, userId: req.user.id },
      { $set: updates },
      { new: true, runValidators: true },
    );

    if (!trip)
      return res
        .status(404)
        .json({ message: "Trip not found or not owned by user." });

    return res.status(200).json(trip);
  } catch (error) {
    console.error("Update Trip Error:", error);
    return res.status(500).json({ message: "Server error updating trip." });
  }
};

// ---------------------------------------------------------------------------
// DELETE /api/trips/:id -> delete a trip owned by the user
// ---------------------------------------------------------------------------
exports.deleteTrip = async (req, res) => {
  try {
    const trip = await Trip.findOneAndDelete({
      _id: req.params.id,
      userId: req.user.id,
    });
    if (!trip)
      return res
        .status(404)
        .json({ message: "Trip not found or not owned by user." });
    return res.status(200).json({ message: "Trip deleted successfully." });
  } catch (error) {
    console.error("Delete Trip Error:", error);
    return res.status(500).json({ message: "Server error deleting trip." });
  }
};

// ---------------------------------------------------------------------------
// POST /api/trips/:id/regenerate-day -> regenerate a single day via the LLM
// Body: { dayNumber: number, feedback: string }
// ---------------------------------------------------------------------------
exports.regenerateDay = async (req, res) => {
  try {
    const { dayNumber, feedback } = req.body;
    if (!dayNumber || !feedback) {
      return res
        .status(400)
        .json({ message: "dayNumber and feedback are required." });
    }

    const trip = await Trip.findOne({
      _id: req.params.id,
      userId: req.user.id,
    });
    if (!trip) return res.status(404).json({ message: "Trip not found." });

    const prompt = `
      You are updating a single day of an existing travel itinerary for ${trip.destination}.
      Trip budget tier: ${trip.budgetTier}.
      The traveler's feedback for Day ${dayNumber} is: "${feedback}"

      Output ONLY a valid JSON object for the replacement day, in this exact structure:
      {
        "dayNumber": ${dayNumber},
        "activities": [
          { "title": "Activity name", "description": "Brief text details", "estimatedCostUSD": 20, "timeOfDay": "Morning" }
        ]
      }
      "timeOfDay" must be one of: "Morning", "Afternoon", "Evening".
    `;

    const newDay = await callGemini(prompt);

    const dayExists = trip.itinerary.some((d) => d.dayNumber === dayNumber);
    if (dayExists) {
      trip.itinerary = trip.itinerary.map((d) =>
        d.dayNumber === dayNumber ? newDay : d,
      );
    } else {
      trip.itinerary.push(newDay);
      trip.itinerary.sort((a, b) => a.dayNumber - b.dayNumber);
    }

    await trip.save();
    return res.status(200).json(trip);
  } catch (error) {
    console.error("Regenerate Day Error:", error);
    return res.status(500).json({
      message: "Fail-safe: could not regenerate this day. Please try again.",
    });
  }
};
