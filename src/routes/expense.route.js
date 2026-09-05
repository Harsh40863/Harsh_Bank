import express from "express";
import { authmiddleware } from "../middleware/auth.middleware.js";
import {
  createExpense,
  getExpenses,
  getExpenseSummary,
  deleteExpense,
} from "../controllers/expense.controller.js";

export const expense_router = express.Router();

// All expense routes require valid user authentication
expense_router.post("/", authmiddleware, createExpense);
expense_router.get("/", authmiddleware, getExpenses);
expense_router.get("/summary", authmiddleware, getExpenseSummary);
expense_router.delete("/:id", authmiddleware, deleteExpense);

export default expense_router;
