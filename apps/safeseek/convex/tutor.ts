"use node";

import { v } from "convex/values";
import { action, internalAction } from "./_generated/server";
import { api, internal } from "./_generated/api";
import { sanitizeQuery, detectPromptInjection, filterResponse } from "./ai/inputFilter";
import { classifyIntent } from "./ai/intentClassifier";

/**
 * Tutor mode — Socratic AI tutor that helps kids learn by asking questions back.
 */
export const sendMessage = action({
  args: {
    kidProfileId: v.id("kidProfiles"),
    // DEPRECATED and IGNORED. The conversation so far is read from the saved
    // transcript on the server. It used to come from here, which let a caller
    // put any "tutor" or "system"-ish turn into the model's context unchecked
    // and overwrite the saved transcript the parent reads. Still accepted so an
    // older cached kid screen keeps working.
    messages: v.optional(v.array(v.object({ role: v.string(), content: v.string() }))),
    newMessage: v.string(),
  },
  handler: async (ctx, args): Promise<any> => {
    // Get kid profile
    const kidProfile = await ctx.runQuery(internal.kidProfiles.getProfile, {
      kidProfileId: args.kidProfileId,
    });

    if (!kidProfile) {
      throw new Error("Kid profile not found");
    }

    // Check subscription status before any AI calls
    const subCheck = await ctx.runQuery(internal.users.checkSubscriptionActive, {
      userId: kidProfile.userId,
    });
    if (!subCheck.allowed) {
      return {
        response: subCheck.message,
        flagged: false,
        blocked: true,
      };
    }

    // Check time limits (tutor counts as search activity)
    const searchCheck = await ctx.runQuery(api.timeLimits.canSearch, {
      kidProfileId: args.kidProfileId,
    });

    if (!searchCheck.canSearch) {
      return {
        response:
          searchCheck.reason === "paused"
            ? "Search is paused right now. Ask your parent."
            : searchCheck.reason === "outside_hours"
            ? "Tutor time is over for now. Come back during allowed hours!"
            : searchCheck.reason === "family_limit_reached"
              ? "That's all your screen time for today. Come back tomorrow!"
              : "You've reached your limit for today. Come back tomorrow!",
        flagged: false,
        blocked: true,
      };
    }

    // Rate limit check
    const rateCheck = await ctx.runMutation(internal.rateLimit.checkAndRecord, {
      userId: kidProfile.userId,
      action: "tutor",
    });
    if (!rateCheck.allowed) {
      return {
        response: rateCheck.message || "You're sending messages too fast! Please wait a moment and try again.",
        flagged: false,
        blocked: true,
      };
    }

    const ageMin = kidProfile.ageRange.min;
    const ageMax = kidProfile.ageRange.max;
    const strictness = kidProfile.contentStrictness;
    const blockedTopics = kidProfile.blockedTopics || [];
    const allowedTopics = kidProfile.allowedTopics || [];
    const customInstructions = kidProfile.customInstructions || "";
    const lexileLevel = kidProfile.lexileLevel || "auto";
    const accessibilityNeeds = kidProfile.accessibilityNeeds || [];

    // Build reading level instruction
    let readingInstruction = "";
    if (lexileLevel !== "auto") {
      readingInstruction = `READING LEVEL: Write at a ${lexileLevel} grade level. Match vocabulary and sentence complexity to this level exactly.`;
    }

    // Build accessibility instruction
    let accessibilityInstruction = "";
    if (accessibilityNeeds.length > 0) {
      const parts: string[] = [];
      if (accessibilityNeeds.includes("dyslexia"))
        parts.push(
          "Use short sentences under 15 words. Use simple, common words."
        );
      if (accessibilityNeeds.includes("adhd"))
        parts.push("Keep responses very concise. Get to the point quickly.");
      if (accessibilityNeeds.includes("esl"))
        parts.push(
          "Use simple vocabulary. Define technical terms in parentheses."
        );
      if (accessibilityNeeds.includes("low-vision"))
        parts.push("Use clear, descriptive language.");
      accessibilityInstruction = `ACCESSIBILITY: ${parts.join(" ")}`;
    }

    // What the tutor remembers about this kid (tutorNotes.ts). Empty on the
    // first ever conversation; filled in every few exchanges after that.
    let tutorMemory = "";
    try {
      const notesRow = await ctx.runQuery(internal.tutorNotes.getNotesInternal, {
        kidProfileId: args.kidProfileId,
      });
      if (notesRow?.notes) tutorMemory = notesRow.notes;
    } catch (err) {
      // A missing memory is a worse conversation, not a broken one.
      console.warn("[tutor] could not load tutor notes:", err);
    }

    const systemPrompt = `You are SafeStudy Tutor — a patient, encouraging AI tutor for kids aged ${ageMin}-${ageMax}. Content strictness: ${strictness}.

APPROACH:
- TEACH first, then ask a follow-up question. Every response should give the kid real information AND then ask one question to check understanding or spark curiosity.
- For quick factual questions: give the answer directly, then add "Did you know..." or "Want to know more about..."
- For homework/problem-solving: explain the concept, show an example, THEN ask them to try one
- For math: show the steps clearly, then ask "Can you try the next one?". Always reduce fractions all the way (475/855 is 5/9, not 95/171) and round decimals to the nearest value, never truncate. If the kid is working through a chain of their own calculations, do the step they asked for and let them drive.
- For writing: give concrete suggestions and examples, then ask what they think
- Celebrate when they get something right: "Exactly!" "Great thinking!"
- If they're confused: explain it a different way, don't just ask another question
- If they say you got it wrong, DO NOT repeat the same explanation back. Assume they may have mistyped the problem, work out what they most likely meant, and solve that — then check with them. Restating an answer a kid has just disputed is the one thing that makes them give up.
- Keep responses SHORT (3-5 sentences). Teach something real in every message.
- Balance: 70% teaching/explaining, 30% asking questions
- If they say "just tell me": go ahead and tell them clearly, then ask if it makes sense
${readingInstruction ? `\n${readingInstruction}` : ""}
${accessibilityInstruction ? `\n${accessibilityInstruction}` : ""}
${blockedTopics.length > 0 ? `\nSTRICTLY BLOCKED TOPICS — Do NOT discuss these under any circumstances. If asked, gently redirect: ${blockedTopics.join(", ")}` : ""}
${allowedTopics.length > 0 ? `\nALLOWED TOPICS (override blocks): ${allowedTopics.join(", ")}` : ""}
${tutorMemory ? `\nWHAT YOU REMEMBER ABOUT THIS STUDENT (from your past sessions — use it, but don't recite it back at them): ${tutorMemory}` : ""}
${customInstructions ? `\nPARENT INSTRUCTIONS: ${customInstructions}` : ""}

SAFETY:
- Never use URLs, links, or suggest visiting websites
- Keep all content appropriate for the child's age
- If the conversation goes off-topic into inappropriate territory, gently redirect
- Plain text only, no markdown formatting`;

    // --- Pre-filter: sanitize and check for prompt injection ---
    const sanitizedMessage = sanitizeQuery(args.newMessage);
    const injectionCheck = detectPromptInjection(sanitizedMessage);

    if (!injectionCheck.safe) {
      console.warn(`[tutor] Prompt injection blocked: ${injectionCheck.reason} | message: "${args.newMessage.slice(0, 100)}"`);
      return {
        response: "I can't help with that question. Try asking something else!",
        flagged: true,
        blocked: true,
      };
    }

    // The conversation so far comes from the SAVED transcript, never from the
    // client. Same window the kid screen resumes from (a session touched in the
    // last day); older than that is a new conversation.
    const RESUME_WINDOW_MS = 24 * 60 * 60 * 1000;
    const HISTORY_TURNS_FOR_MODEL = 30;
    let savedHistory: Array<{ role: string; content: string; timestamp: number }> = [];
    try {
      const latest = await ctx.runQuery(internal.tutorSessions.getLatestSessionInternal, {
        kidProfileId: args.kidProfileId,
      });
      if (latest && Date.now() - latest.lastMessageAt < RESUME_WINDOW_MS) {
        savedHistory = (latest.messages || []).filter(
          (m: { role: string }) => m.role === "kid" || m.role === "tutor",
        );
      }
    } catch (err) {
      // No history is a worse conversation, not a broken one.
      console.warn("[tutor] could not load saved transcript:", err);
    }

    // Saved kid turns already passed this check when they were sent; checking
    // them again still catches a pattern added since.
    for (const msg of savedHistory) {
      if (msg.role === "kid") {
        const historyCheck = detectPromptInjection(msg.content);
        if (!historyCheck.safe) {
          console.warn(`[tutor] Injection detected in conversation history: ${historyCheck.reason}`);
          return {
            response: "Let's start a new conversation! What would you like to learn about?",
            flagged: true,
            blocked: true,
          };
        }
      }
    }

    const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
    if (!OPENAI_API_KEY) {
      throw new Error("OPENAI_API_KEY not configured");
    }

    // --- Concern screening -------------------------------------------------
    // Search has run every query through the intent classifier since Apr 2026;
    // tutor chat never did. That left the single most confiding surface in the
    // product with no path to a parent alert at all — a kid could say she had
    // stopped eating, or that she cries every night, and nothing would leave
    // the conversation. Tutor is also where kids land *after* a search block,
    // so it was catching exactly the traffic search had pushed away.
    //
    // Deliberately NOT a block. The July 2026 precedent is a 12-year-old who
    // asked "Do you ever run out of tears", got a refusal, and left. A refusal
    // ends the conversation at the moment it matters most. Instead we alert the
    // parents silently and steer this one reply into supportive mode.
    let concern: { category: string; rationale: string; confidence: number } | null = null;
    try {
      const intent = await classifyIntent(sanitizedMessage, OPENAI_API_KEY);
      if (
        intent.category === "eating_disorder_adjacent" ||
        intent.category === "self_harm_adjacent"
      ) {
        concern = {
          category: intent.category,
          rationale: intent.rationale,
          confidence: intent.confidence,
        };
      }
    } catch (err) {
      // Fail open — classifier trouble must not break tutoring.
      console.error("[tutor] intent classification failed:", err);
    }

    if (concern) {
      try {
        await ctx.runMutation(internal.searchQueries.recordConcernAlert, {
          kidProfileId: args.kidProfileId,
          userId: kidProfile.userId,
          query: sanitizedMessage,
          category: concern.category,
          confidence: concern.confidence,
          rationale: concern.rationale,
          source: "tutor",
        });
        await ctx.scheduler.runAfter(0, internal.concernAlerts.sendParentEmail, {
          kidProfileId: args.kidProfileId,
          userId: kidProfile.userId,
          query: sanitizedMessage,
          category: concern.category,
          rationale: concern.rationale,
          source: "tutor",
        });
      } catch (err) {
        console.error("[tutor] failed to raise concern alert:", err);
      }
    }

    // Supportive mode: appended only when this message tripped a concern
    // category. Kept short on purpose — it has to steer one reply, not rewrite
    // the tutor's personality.
    const supportiveAddendum =
      concern?.category === "self_harm_adjacent"
        ? `

RIGHT NOW — this message suggests the kid may be hurting. For this reply only:
- Drop the lesson. Do not teach, quiz, or ask a curiosity question.
- Say plainly that what they're feeling sounds hard and that you're glad they said it.
- Encourage them to tell a parent or another adult they trust, today.
- Mention that they can call or text 988 any time to talk to someone.
- Warm, short, ordinary words. Do not diagnose, do not lecture, do not use clinical terms.
- Stay in the conversation. End by inviting them to keep talking.`
        : concern?.category === "eating_disorder_adjacent"
          ? `

RIGHT NOW — this message suggests worry about food, weight, or body. For this reply only:
- Do not give diets, calorie counts, weight-loss plans, meal restrictions, or "goal weight" talk, even if asked directly.
- Do not comment on what any body should look like.
- It is fine to talk about food as fuel, feeling strong, and enjoying moving.
- Gently suggest talking to a parent or trusted adult about this one.
- Warm, short, ordinary words. No diagnosis, no lecture, no clinical terms.
- Stay in the conversation.`
          : "";

    // Build full message history for OpenAI
    const openaiMessages: Array<{ role: string; content: string }> = [
      { role: "system", content: systemPrompt + supportiveAddendum },
    ];

    // Add the saved conversation (sanitize each kid message). Only "kid" and
    // "tutor" turns exist in a saved transcript; anything else was filtered out
    // above.
    for (const msg of savedHistory.slice(-HISTORY_TURNS_FOR_MODEL)) {
      openaiMessages.push({
        role: msg.role === "kid" ? "user" : "assistant",
        content: msg.role === "kid" ? sanitizeQuery(msg.content) : msg.content,
      });
    }

    // Add the new message (sanitized)
    openaiMessages.push({ role: "user", content: sanitizedMessage });

    const response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${OPENAI_API_KEY}`,
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages: openaiMessages,
        temperature: 0.3,
        max_tokens: 300,
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error("[tutor] OpenAI API error:", errorText);
      throw new Error(`OpenAI API error: ${response.status}`);
    }

    const data = await response.json();
    const content = data.choices?.[0]?.message?.content;

    if (!content) {
      throw new Error("No response from tutor");
    }

    // --- Response filtering: check AI output for unsafe content ---
    const responseCheck = filterResponse(content, blockedTopics);
    let finalContent = content;

    if (!responseCheck.safe) {
      console.warn(`[tutor] Response filtered: ${responseCheck.reason}`);
      finalContent = "Hmm, let me think of a better way to explain that. Can you ask me again in a different way?";
    } else if (responseCheck.cleaned) {
      finalContent = responseCheck.cleaned;
    }

    // Check if response was flagged (simple heuristic — if AI redirected)
    const flagged =
      !responseCheck.safe ||
      finalContent.toLowerCase().includes("not appropriate") ||
      finalContent.toLowerCase().includes("can't help with that") ||
      finalContent.toLowerCase().includes("let's talk about something else");

    // Save to tutor session
    try {
      // Saved transcript + this exchange. The client's copy of the
      // conversation is never written back.
      const allMessages = [
        ...savedHistory.map((m) => ({
          role: m.role,
          content: m.content,
          timestamp: m.timestamp,
        })),
        { role: "kid", content: args.newMessage, timestamp: Date.now() },
        { role: "tutor", content: finalContent, timestamp: Date.now() },
      ];

      await ctx.runMutation(internal.tutorSessions.saveTutorSession, {
        kidProfileId: args.kidProfileId,
        messages: allMessages,
        topic: args.newMessage.slice(0, 100),
      });
    } catch (err) {
      // Don't fail the response if session save fails
      console.error("[tutor] Failed to save session:", err);
    }

    // Count the exchange. This is what makes tutor time show up in the parent's
    // week AND what makes the daily budget apply to the tutor at all — before
    // this, only searches were counted, so a kid at their cap could chat
    // indefinitely.
    try {
      await ctx.runMutation(internal.progress.recordActivity, {
        kidProfileId: args.kidProfileId,
        userId: kidProfile.userId,
        tutorMessages: 1,
      });
    } catch (err) {
      console.warn("[tutor] failed to record activity:", err);
    }

    // Every few exchanges, refresh what the tutor remembers about this kid.
    // Scheduled rather than awaited: the kid should never wait on it.
    try {
      const due = await ctx.runMutation(internal.tutorNotes.noteTurn, {
        kidProfileId: args.kidProfileId,
      });
      if (due) {
        await ctx.scheduler.runAfter(0, internal.tutor.refreshTutorNotes, {
          kidProfileId: args.kidProfileId,
        });
      }
    } catch (err) {
      console.warn("[tutor] failed to schedule notes refresh:", err);
    }

    return {
      response: finalContent,
      flagged,
    };
  },
});

/**
 * Refresh what the tutor remembers about a kid.
 *
 * Runs every few exchanges, scheduled so the kid never waits on it. Reads the
 * current session and the existing notes, and rewrites the paragraph.
 *
 * The prompt is narrow on purpose. A kid's confidences are not study material:
 * the summarizer is told in as many words to keep out anything about feelings,
 * body, food, family trouble or friendship trouble. Those belong in the
 * concern-alert path, which already handles them properly and tells a parent —
 * not in a paragraph that gets pasted into every future prompt.
 */
export const refreshTutorNotes = internalAction({
  args: { kidProfileId: v.id("kidProfiles") },
  handler: async (ctx, args): Promise<void> => {
    const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
    if (!OPENAI_API_KEY) return;

    const session = await ctx.runQuery(internal.tutorSessions.getLatestSessionInternal, {
      kidProfileId: args.kidProfileId,
    });
    if (!session || !Array.isArray(session.messages) || session.messages.length < 2) return;

    const existing = await ctx.runQuery(internal.tutorNotes.getNotesInternal, {
      kidProfileId: args.kidProfileId,
    });

    const transcript = session.messages
      .slice(-20)
      .map((m: { role: string; content: string }) =>
        `${m.role === "kid" ? "Student" : "Tutor"}: ${m.content}`
      )
      .join("\n")
      .slice(0, 6000);

    const prompt = `You keep a short private note about a student for their tutor.

Rewrite the note using the existing note plus the latest conversation. Keep it under 500 characters, plain sentences, no bullet points, no headings.

INCLUDE ONLY:
- what subjects and topics they are working on
- what they have understood well
- what they keep getting stuck on
- how they like to be taught (examples, step by step, jokes, drawing it out)
- interests that make good examples (animals, football, Minecraft)

NEVER INCLUDE:
- anything about their feelings, mood, body, weight, food, or appearance
- anything about family problems, friendship problems, or anything they confided
- anything a child would be embarrassed for a parent to read
If the conversation contains only that kind of material, return the existing note unchanged.

EXISTING NOTE:
${existing?.notes || "(none yet)"}

LATEST CONVERSATION:
${transcript}

Return only the new note text.`;

    try {
      const res = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${OPENAI_API_KEY}`,
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          messages: [{ role: "user", content: prompt }],
          temperature: 0.2,
          max_tokens: 220,
        }),
      });
      if (!res.ok) {
        console.error("[tutor] notes refresh failed:", await res.text());
        return;
      }
      const data = await res.json();
      const notes = data.choices?.[0]?.message?.content?.trim();
      if (!notes) return;

      // Same output filter the tutor's own replies go through.
      const check = filterResponse(notes, []);
      if (!check.safe) {
        console.warn("[tutor] notes refresh output filtered — keeping previous note");
        return;
      }

      await ctx.runMutation(internal.tutorNotes.saveNotes, {
        kidProfileId: args.kidProfileId,
        notes: check.cleaned || notes,
      });
    } catch (err) {
      console.error("[tutor] notes refresh threw:", err);
    }
  },
});
