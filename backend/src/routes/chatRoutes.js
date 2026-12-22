import express from "express";
import mongoose from "mongoose";
import Conversation from "../models/Conversation.js";
import { askGemini, streamGemini, chatWithTools } from "../utils/geminiClient.js";
import { chatRateLimit } from "../middlewares/chatRateLimit.js";
import { retrieveAndAnswer } from "../utils/rag.js";
import { cachedRetrieveAndAnswer } from "../utils/ragCache.js";
import {
  isDevelopmentBenchmarkRequest,
  isDevelopmentCacheBypass,
} from "../utils/cacheBypass.js";
import protect from "../middlewares/protect.js";

const router = express.Router();

const hasText = (value) => typeof value === "string" && value.trim().length > 0;
const retrieveBenchmarkAnswer = async () => ({
  answer: 'Deterministic TeamForge benchmark response.',
  sources: ['benchmark-fixture'],
  retrievedScores: [1],
  skippedLLMCall: true,
});


router.post("/", protect, chatRateLimit, async (req, res) => {
  try {
    const { message } = req.body;
    if (!hasText(message)) {
      return res.status(400).json({ error: "Message is required" });
    }

    const userId = req.user._id; 

    const conversation = await Conversation.create({ userId, messages: [] });

    if (!conversation) {
      return res.status(404).json({ error: "Conversation not found" });
    }

    conversation.messages.push({ role: "user", content: message });

    const reply = await askGemini(conversation.messages);

    conversation.messages.push({ role: "model", content: reply });
    await conversation.save();

    res.json({ conversationId: conversation._id, reply });
  } catch (err) {
    console.error(err);
    res.status(err.message?.includes("429") ? 429 : 500).json({
      error: "Assistant is a bit busy, try again in a moment."
    });
  }
});


router.post("/stream", protect, chatRateLimit, async (req, res) => {
  const { message } = req.body;
  if (!hasText(message)) {
    return res.status(400).json({ error: "Message is required" });
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");

  try {
    await streamGemini(
      [{ role: "user", content: message }],
      piece => res.write(`data: ${JSON.stringify({ text: piece })}\n\n`)
    );
    res.write("data: [DONE]\n\n");
    res.end();
  } catch (err) {
    console.error(err);
    res.write(`data: ${JSON.stringify({ error: "Stream failed" })}\n\n`);
    res.end();
  }

  req.on("close", () => res.end());
});

router.post("/ask-docs", protect, chatRateLimit, async (req, res) => {
  try {
    const { question } = req.body;
    if (!hasText(question)) {
      return res.status(400).json({ error: "Question is required" });
    }

    const benchmarkRetrieve = isDevelopmentBenchmarkRequest(req) &&
      process.env.TEAMFORGE_BENCHMARK_DETERMINISTIC_QA === '1'
      ? retrieveBenchmarkAnswer
      : retrieveAndAnswer;
    const result = isDevelopmentCacheBypass(req)
      ? { ...(await benchmarkRetrieve(question)), cached: false }
      : await cachedRetrieveAndAnswer(question, benchmarkRetrieve);
    res.json(result);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Assistant is a bit busy, try again in a moment." });
  }
});



router.post("/assistant", protect, chatRateLimit, async (req, res) => {
  try {
    const { message, conversationId } = req.body;
    if (!hasText(message)) {
      return res.status(400).json({ error: "Message is required" });
    }

    let conversation;
    if (conversationId) {
      if (!mongoose.Types.ObjectId.isValid(conversationId)) {
        return res.status(400).json({ error: "Invalid conversation ID" });
      }
      conversation = await Conversation.findOne({
        _id: conversationId,
        userId: req.user._id,
      });
      if (!conversation) {
        return res.status(404).json({ error: "Conversation not found" });
      }
    } else {
      conversation = await Conversation.create({
        userId: req.user._id,
        messages: [],
      });
    }

    conversation.messages.push({ role: "user", content: message });

    const { reply, toolsUsed } = await chatWithTools(conversation.messages, req.user._id);

    conversation.messages.push({ role: "model", content: reply });
    await conversation.save();

    res.json({ reply, toolsUsed, conversationId: conversation._id });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Assistant is a bit busy, try again in a moment." });
  }
});

router.post("/:conversationId", protect, chatRateLimit, async (req, res) => {
  try {
    const { message } = req.body;
    if (!hasText(message)) {
      return res.status(400).json({ error: "Message is required" });
    }

    const userId = req.user._id; 
    const { conversationId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(conversationId)) {
      return res.status(400).json({ error: "Invalid conversation ID" });
    }
    const conversation = await Conversation.findOne({ _id: conversationId, userId });

    if (!conversation) {
      return res.status(404).json({ error: "Conversation not found" });
    }

    conversation.messages.push({ role: "user", content: message });

    const reply = await askGemini(conversation.messages);

    conversation.messages.push({ role: "model", content: reply });
    await conversation.save();

    res.json({ conversationId: conversation._id, reply });
  } catch (err) {
    console.error(err);
    res.status(err.message?.includes("429") ? 429 : 500).json({
      error: "Assistant is a bit busy, try again in a moment."
    });
  }
});


export default router;