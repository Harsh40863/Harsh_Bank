import Expense from "../models/expense.model.js";
import Account from "../models/account.model.js";

// 1. Create a new expense for the authenticated user
export const createExpense = async (req, res) => {
  try {
    const { accountId, amount, category, subcategory, note, date } = req.body;

    if (!amount || !category) {
      return res.status(400).json({ message: "Amount and category are required." });
    }

    // Default to user's first active account if not explicitly passed
    let targetAccount = accountId;
    if (!targetAccount) {
      const userAcc = await Account.findOne({ user: req.user._id, status: "active" });
      if (!userAcc) {
        return res.status(400).json({ message: "No active account found for user." });
      }
      targetAccount = userAcc._id;
    }

    const expense = await Expense.create({
      user: req.user._id,
      account: targetAccount,
      amount: Number(amount),
      category: category.trim(),
      subcategory: subcategory?.trim() || "",
      note: note?.trim() || "",
      date: date ? new Date(date) : new Date(),
    });

    return res.status(201).json({
      message: `Expense of ₹${expense.amount} recorded under ${expense.category}`,
      expense: {
        id: expense._id,
        amount: expense.amount,
        category: expense.category,
        subcategory: expense.subcategory,
        note: expense.note,
        date: expense.date.toISOString().split("T")[0],
      },
    });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

// 2. List expenses for the authenticated user
export const getExpenses = async (req, res) => {
  try {
    const { startDate, endDate, category, accountId } = req.query;

    const filter = { user: req.user._id };

    if (accountId) {
      filter.account = accountId;
    }

    if (category) {
      filter.category = new RegExp(`^${category.trim()}$`, "i");
    }

    if (startDate || endDate) {
      filter.date = {};
      if (startDate) filter.date.$gte = new Date(startDate);
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        filter.date.$lte = end;
      }
    }

    const expenses = await Expense.find(filter).sort({ date: -1 });

    const formatted = expenses.map((exp) => ({
      id: exp._id,
      date: exp.date.toISOString().split("T")[0],
      amount: exp.amount,
      category: exp.category,
      subcategory: exp.subcategory,
      note: exp.note,
    }));

    return res.status(200).json({ expenses: formatted });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

// 3. Get category summary & total for the authenticated user
export const getExpenseSummary = async (req, res) => {
  try {
    const { startDate, endDate, category } = req.query;

    const match = { user: req.user._id };

    if (category) {
      match.category = new RegExp(`^${category.trim()}$`, "i");
    }

    if (startDate || endDate) {
      match.date = {};
      if (startDate) match.date.$gte = new Date(startDate);
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        match.date.$lte = end;
      }
    }

    const summary = await Expense.aggregate([
      { $match: match },
      {
        $group: {
          _id: "$category",
          total_amount: { $sum: "$amount" },
          number_of_expenses: { $sum: 1 },
        },
      },
      {
        $project: {
          _id: 0,
          category: "$_id",
          total_amount: { $round: ["$total_amount", 2] },
          number_of_expenses: 1,
        },
      },
      { $sort: { total_amount: -1 } },
    ]);

    const totalSpent = summary.reduce((sum, item) => sum + item.total_amount, 0);

    return res.status(200).json({
      total: Math.round(totalSpent * 100) / 100,
      summary,
    });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

// 4. Delete an expense (strictly authenticated user only)
export const deleteExpense = async (req, res) => {
  try {
    const { id } = req.params;

    const expense = await Expense.findOne({ _id: id, user: req.user._id });
    if (!expense) {
      return res.status(404).json({ message: "Expense not found in your account or access denied." });
    }

    await Expense.deleteOne({ _id: id });
    return res.status(200).json({ message: `Expense of ₹${expense.amount} deleted successfully.` });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};
