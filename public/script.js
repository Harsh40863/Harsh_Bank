// Global State Management
let currentUser = null;
let activeAccounts = [];
let isSystemModeEnabled = false;
let chatThreadId = null;
const ADMIN_EMAIL = 'admin@harshbank.com';
const AI_SERVICE_URL = '/api/ai';

// Initialize on page load
document.addEventListener("DOMContentLoaded", () => {
    initApp();
    setupEventHandlers();
    initResizablePartitions();
    generateIdempotencyKey();
});

// Toast Notification Manager
function showToast(title, message, type = "info") {
    const container = document.getElementById("toastContainer");
    const toast = document.createElement("div");
    toast.className = `toast ${type}`;
    
    let icon = "ℹ️";
    if (type === "success") icon = "✅";
    if (type === "error") icon = "❌";
    if (type === "warning") icon = "⚠️";
    
    toast.innerHTML = `
        <span class="toast-icon">${icon}</span>
        <div class="toast-content">
            <div class="toast-title">${title}</div>
            <div class="toast-message">${message}</div>
        </div>
        <button class="toast-close">&times;</button>
    `;
    
    container.appendChild(toast);
    
    // Auto-remove after 5 seconds
    const timer = setTimeout(() => {
        toast.remove();
    }, 5000);
    
    // Close button handler
    toast.querySelector(".toast-close").addEventListener("click", () => {
        clearTimeout(timer);
        toast.remove();
    });
}

// Generate unique idempotency key for transactions
function generateIdempotencyKey() {
    const randomBytes = Array.from({length: 16}, () => Math.floor(Math.random() * 256));
    const hexString = randomBytes.map(b => b.toString(16).padStart(2, '0')).join('');
    // Format as UUID v4
    const key = [
        hexString.substring(0, 8),
        hexString.substring(8, 12),
        "4" + hexString.substring(13, 16),
        ((parseInt(hexString.substring(16, 18), 16) & 0x3f) | 0x80).toString(16) + hexString.substring(18, 20),
        hexString.substring(20, 32)
    ].join('-');
    
    document.getElementById("txIdempotencyKey").value = key;
}

// Helper to make API requests with JSON headers & error handling
async function apiRequest(url, method = "GET", body = null) {
    const headers = {
        "Content-Type": "application/json"
    };

    // Attach Authorization header if token is stored in memory or localStorage
    const savedUser = currentUser || JSON.parse(localStorage.getItem("banking_user") || "null");
    if (savedUser && savedUser.token) {
        headers["Authorization"] = `Bearer ${savedUser.token}`;
    }

    const options = {
        method,
        headers
    };
    
    if (body) {
        options.body = JSON.stringify(body);
    }
    
    try {
        const response = await fetch(url, options);
        const data = await response.json();
        
        if (!response.ok) {
            const err = new Error(data.message || `Request failed with status ${response.status}`);
            err.status = response.status;
            throw err;
        }
        return data;
    } catch (error) {
        console.error(`API Error (${url}):`, error);
        throw error;
    }
}

// Switch between Auth Panels (Sign In vs Register)
function setupAuthTabs() {
    const tabSignIn = document.getElementById("tabSignIn");
    const tabSignUp = document.getElementById("tabSignUp");
    const signInForm = document.getElementById("signInForm");
    const signUpForm = document.getElementById("signUpForm");
    
    tabSignIn.addEventListener("click", () => {
        tabSignIn.classList.add("active");
        tabSignUp.classList.remove("active");
        signInForm.classList.add("active");
        signUpForm.classList.remove("active");
    });
    
    tabSignUp.addEventListener("click", () => {
        tabSignUp.classList.add("active");
        tabSignIn.classList.remove("active");
        signUpForm.classList.add("active");
        signInForm.classList.remove("active");
    });
}

// Handle login state restoration from localStorage / cookies
async function initApp() {
    setupAuthTabs();
    
    const savedUser = localStorage.getItem("banking_user");
    if (savedUser) {
        showAuthLoading();
        try {
            currentUser = JSON.parse(savedUser);
            // Fetch accounts so backend authmiddleware verifies JWT + Redis blacklist before revealing dashboard
            await fetchUserAccounts();
            showDashboard();
        } catch (err) {
            console.error("Init app error:", err);
            if (err.status === 401 || err.status === 403) {
                console.log("Session expired or invalid, cleaning up.");
                clearLocalSession();
            } else {
                // Keep the session and show dashboard anyway for network/server errors
                showDashboard();
                showToast("Connection Alert", "Could not synchronize with the database. Working offline.", "warning");
            }
        }
    } else {
        showAuth();
    }
}

function resetChatUI() {
    const container = document.getElementById("chatMessages");
    if (!container) return;
    const userName = currentUser ? currentUser.name : "there";
    container.innerHTML = `
        <div class="chat-bubble bot-bubble">
            <p>Hello <strong>${userName}</strong>! I'm <strong>HarshBot</strong>, your AI banking assistant. I can track your personal expenses in your isolated database, analyze bank spending, fetch live crypto & stock market prices, or check loan eligibility. How can I help you today?</p>
        </div>
    `;
    container.scrollTop = 0;
}

function loadUserChatHistory(userId) {
    const container = document.getElementById("chatMessages");
    if (!container) return;
    const history = JSON.parse(localStorage.getItem(`chat_history_${userId}`) || "[]");
    if (history.length > 0) {
        container.innerHTML = "";
        history.forEach(item => {
            renderChatMessage(item.role, item.content, false);
        });
    } else {
        resetChatUI();
    }
}

function clearLocalSession() {
    currentUser = null;
    activeAccounts = [];
    chatThreadId = null;
    document.getElementById("accountsList").innerHTML = "";
    document.getElementById("txFromAccount").innerHTML = `<option value="" disabled selected>Select source account</option>`;
    localStorage.removeItem("banking_user");
    const container = document.getElementById("chatMessages");
    if (container) container.innerHTML = "";
    showAuth();
}

function showAuthLoading() {
    const loader = document.getElementById("authLoadingView");
    if (loader) loader.classList.add("active");
    document.getElementById("authView").classList.remove("active");
    document.getElementById("dashboardView").classList.remove("active");
    document.getElementById("userProfileNav").style.display = "none";
}

function showAuth() {
    const loader = document.getElementById("authLoadingView");
    if (loader) loader.classList.remove("active");
    document.getElementById("authView").classList.add("active");
    document.getElementById("dashboardView").classList.remove("active");
    document.getElementById("userProfileNav").style.display = "none";
}

function showDashboard() {
    const loader = document.getElementById("authLoadingView");
    if (loader) loader.classList.remove("active");
    document.getElementById("authView").classList.remove("active");
    document.getElementById("dashboardView").classList.add("active");
    document.getElementById("userProfileNav").style.display = "flex";
    
    // Setup user-isolated persistent chat state
    const userId = currentUser._id || currentUser.id || "user";
    let savedThread = localStorage.getItem(`chat_thread_${userId}`);
    if (!savedThread) {
        savedThread = `user_${userId}_thread`;
        localStorage.setItem(`chat_thread_${userId}`, savedThread);
    }
    chatThreadId = savedThread;
    loadUserChatHistory(userId);

    // Update headers and profile details
    document.getElementById("navUserName").textContent = currentUser.name;
    document.getElementById("sidebarName").textContent = currentUser.name;
    document.getElementById("sidebarEmail").textContent = currentUser.email;
    document.getElementById("avatarLetter").textContent = currentUser.name.charAt(0).toUpperCase();
    document.getElementById("sidebarAvatar").textContent = currentUser.name.charAt(0).toUpperCase();
    
    // Show role badge
    const roleBadge = document.getElementById("sidebarRoleBadge");
    const navUserRole = document.getElementById("navUserRole");
    if (currentUser.systemUser) {
        roleBadge.textContent = "System User";
        roleBadge.className = "badge badge-active";
        navUserRole.textContent = "System User";
    } else {
        roleBadge.textContent = "Customer";
        roleBadge.className = "badge badge-muted";
        navUserRole.textContent = "Customer";
    }
    
    updateSystemConsoleView();
    checkAdminLogin();
}

// Setup Event Listeners
function setupEventHandlers() {
    // 1. Sign In Form
    document.getElementById("signInForm").addEventListener("submit", async (e) => {
        e.preventDefault();
        const submitBtn = e.target.querySelector("button[type='submit']");
        const textSpan = submitBtn.querySelector("span");
        const spinner = submitBtn.querySelector(".spinner");
        
        textSpan.style.display = "none";
        spinner.style.display = "inline-block";
        submitBtn.disabled = true;
        
        const email = document.getElementById("loginEmail").value;
        const password = document.getElementById("loginPassword").value;
        
        try {
            const data = await apiRequest("/api/auth/login", "POST", { email, password });
            
            // Set currentUser including the token returned from the backend
            currentUser = data.user;
            currentUser.token = data.token;
            
            await fetchUserAccounts();
            
            localStorage.setItem("banking_user", JSON.stringify(currentUser));
            showDashboard();
            showToast("Login Successful", `Welcome back, ${currentUser.name}!`, "success");
            e.target.reset();
        } catch (err) {
            showToast("Authentication Failed", err.message, "error");
        } finally {
            textSpan.style.display = "inline-block";
            spinner.style.display = "none";
            submitBtn.disabled = false;
        }
    });

    // 2. Sign Up Form
    document.getElementById("signUpForm").addEventListener("submit", async (e) => {
        e.preventDefault();
        const submitBtn = e.target.querySelector("button[type='submit']");
        const textSpan = submitBtn.querySelector("span");
        const spinner = submitBtn.querySelector(".spinner");
        
        textSpan.style.display = "none";
        spinner.style.display = "inline-block";
        submitBtn.disabled = true;
        
        const name = document.getElementById("registerName").value;
        const email = document.getElementById("registerEmail").value;
        const password = document.getElementById("registerPassword").value;
        const systemUser = false;
        
        try {
            const data = await apiRequest("/api/auth/register", "POST", { name, email, password, systemUser });
            
            currentUser = data.user;
            currentUser.token = data.token;
            
            await fetchUserAccounts();
            
            localStorage.setItem("banking_user", JSON.stringify(currentUser));
            showDashboard();
            showToast("Registration Successful", `Welcome to Harsh Bank, ${currentUser.name}!`, "success");
            e.target.reset();
        } catch (err) {
            showToast("Registration Failed", err.message, "error");
        } finally {
            textSpan.style.display = "inline-block";
            spinner.style.display = "none";
            submitBtn.disabled = false;
        }
    });

    // 3. Log Out Button
    document.getElementById("logoutBtn").addEventListener("click", async () => {
        try {
            await apiRequest("/api/auth/logout", "GET");
            clearLocalSession();
            showToast("Logged Out", "You have been securely logged out.", "success");
        } catch (err) {
            clearLocalSession(); // Fallback if server unreachable
        }
    });

    // 4. Create Account Button
    document.getElementById("createAccountBtn").addEventListener("click", async (e) => {
        const btn = e.currentTarget;
        const textSpan = btn.querySelector("span");
        const spinner = btn.querySelector(".spinner");
        
        textSpan.style.display = "none";
        spinner.style.display = "inline-block";
        btn.disabled = true;
        
        try {
            const data = await apiRequest("/api/accounts", "POST");
            showToast("Account Created", "Your new checking account is ready.", "success");
            await fetchUserAccounts();
        } catch (err) {
            showToast("Creation Failed", err.message, "error");
        } finally {
            textSpan.style.display = "inline-block";
            spinner.style.display = "none";
            btn.disabled = false;
        }
    });

    // 5. Transfer Form Submission
    document.getElementById("transferForm").addEventListener("submit", async (e) => {
        e.preventDefault();
        const submitBtn = document.getElementById("transferSubmitBtn");
        const textSpan = submitBtn.querySelector("span");
        const spinner = submitBtn.querySelector(".spinner");
        
        textSpan.style.display = "none";
        spinner.style.display = "inline-block";
        submitBtn.disabled = true;
        
        const fromAccount = document.getElementById("txFromAccount").value;
        const toAccount = document.getElementById("txToAccount").value.trim();
        const ammount = Number(document.getElementById("txAmount").value);
        const IdempotentKey = document.getElementById("txIdempotencyKey").value;
        
        try {
            const data = await apiRequest("/api/transaction", "POST", {
                fromAccount,
                toAccount,
                ammount,
                IdempotentKey
            });
            
            showToast("Transfer Successful", `Transferred ₹${ammount} successfully!`, "success");
            
            // Refresh balances and clear inputs
            await fetchUserAccounts();
            document.getElementById("txToAccount").value = "";
            document.getElementById("txAmount").value = "";
            generateIdempotencyKey(); // Regen key for next tx
        } catch (err) {
            showToast("Transfer Failed", err.message, "error");
        } finally {
            textSpan.style.display = "inline-block";
            spinner.style.display = "none";
            submitBtn.disabled = false;
        }
    });

    // 6. Regenerate Idempotency Key
    document.getElementById("regenIdempotencyBtn").addEventListener("click", generateIdempotencyKey);

    // 7. Toggle System Developer Console Mode
    document.getElementById("systemModeToggle").addEventListener("change", (e) => {
        isSystemModeEnabled = e.target.checked;
        const sysPanel = document.getElementById("systemPanel");
        if (isSystemModeEnabled) {
            sysPanel.style.display = "block";
            sysPanel.scrollIntoView({ behavior: "smooth" });
        } else {
            sysPanel.style.display = "none";
        }
    });

    // 8. System Initial Funding Form
    document.getElementById("systemFundForm").addEventListener("submit", async (e) => {
        e.preventDefault();
        const submitBtn = document.getElementById("systemFundSubmitBtn");
        const textSpan = submitBtn.querySelector("span");
        const spinner = submitBtn.querySelector(".spinner");
        
        textSpan.style.display = "none";
        spinner.style.display = "inline-block";
        submitBtn.disabled = true;
        
        const toAccount = document.getElementById("fundToAccount").value.trim();
        const ammount = Number(document.getElementById("fundAmount").value);
        // Generate random idempotent key for system funding
        const idempotentKey = `sys-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
        
        try {
            await apiRequest("/api/transaction/system/initial-fund", "POST", {
                toAccount,
                ammount,
                idempotentKey
            });
            
            showToast("Funding Completed", `Injected ₹${ammount} into account ${toAccount}.`, "success");
            
            // Reload user accounts in case funded account belongs to logged-in user
            await fetchUserAccounts();
            document.getElementById("fundToAccount").value = "";
            document.getElementById("fundAmount").value = "";
        } catch (err) {
            showToast("Funding Failed", err.message, "error");
        } finally {
            textSpan.style.display = "inline-block";
            spinner.style.display = "none";
            submitBtn.disabled = false;
        }
    });

    // 9. Chat Form Submit
    document.getElementById("chatForm").addEventListener("submit", async (e) => {
        e.preventDefault();
        const input = document.getElementById("chatInput");
        const message = input.value.trim();
        if (!message) return;
        input.value = "";
        await sendChatMessage(message);
    });

    // 10. Quick Action — Bank Spend Analytics
    const btnAnalytics = document.getElementById("btnAnalytics");
    if (btnAnalytics) {
        btnAnalytics.addEventListener("click", () => {
            sendChatMessage("Give me a breakdown of my expenses this month");
        });
    }

    // 11. Quick Action — Expense Tracker Summary (MCP)
    const btnExpenseSummary = document.getElementById("btnExpenseSummary");
    if (btnExpenseSummary) {
        btnExpenseSummary.addEventListener("click", () => {
            sendChatMessage("Show my personal expense tracker category summary");
        });
    }

    // 12. Quick Action — Total Tracked Spending (MCP)
    const btnTotalExpenses = document.getElementById("btnTotalExpenses");
    if (btnTotalExpenses) {
        btnTotalExpenses.addEventListener("click", () => {
            sendChatMessage("What is my total tracked expenses in the expense tracker?");
        });
    }

    // 13. Quick Action — Market & Crypto Overview (MCP)
    const btnMarketOverview = document.getElementById("btnMarketOverview");
    if (btnMarketOverview) {
        btnMarketOverview.addEventListener("click", () => {
            sendChatMessage("Give me a live market and crypto overview");
        });
    }

    // 14. Quick Action — Check Loan Eligibility
    const btnLoanCheck = document.getElementById("btnLoanCheck");
    if (btnLoanCheck) {
        btnLoanCheck.addEventListener("click", () => {
            sendChatMessage("Am I eligible for a loan?");
        });
    }

    // 12. Admin Grant Loan Form Submit
    const adminGrantForm = document.getElementById("adminGrantLoanForm");
    if (adminGrantForm) {
        adminGrantForm.addEventListener("submit", async (e) => {
            e.preventDefault();
            const submitBtn = document.getElementById("adminLoanSubmitBtn");
            const textSpan = submitBtn.querySelector("span");
            const spinner = submitBtn.querySelector(".spinner");
            
            textSpan.style.display = "none";
            spinner.style.display = "inline-block";
            submitBtn.disabled = true;
            
            const toAccount = document.getElementById("adminLoanToAccount").value.trim();
            const ammount = Number(document.getElementById("adminLoanAmount").value);
            const idempotentKey = `admin-loan-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
            
            try {
                await apiRequest("/api/transaction/system/initial-fund", "POST", {
                    toAccount,
                    ammount,
                    idempotentKey
                });
                
                showToast("Loan Granted", `Disbursed ₹${ammount} to account ${toAccount} successfully.`, "success");
                
                // Clear form and refresh ledger
                e.target.reset();
                await fetchLoansDisbursed();
            } catch (err) {
                showToast("Loan Failed", err.message, "error");
            } finally {
                textSpan.style.display = "inline-block";
                spinner.style.display = "none";
                submitBtn.disabled = false;
            }
        });
    }
}

// Update the system console alert boxes and lock/unlock actions depending on user type
function updateSystemConsoleView() {
    const authStatus = document.getElementById("systemAuthStatus");
    const fundSubmit = document.getElementById("systemFundSubmitBtn");
    
    if (currentUser.systemUser) {
        authStatus.className = "alert-box success";
        authStatus.innerHTML = `<span>Authorized: You are logged in as a <strong>System User</strong>. You can fund customer accounts using the console below.</span>`;
        fundSubmit.disabled = false;
    } else {
        authStatus.className = "alert-box warning";
        authStatus.innerHTML = `<span>Unauthorized: You are logged in as a normal <strong>Customer</strong>. To fund accounts, you must register or log in with a <strong>System User</strong> account.</span>`;
        fundSubmit.disabled = true;
    }
}

// Fetch user accounts and their balances
async function fetchUserAccounts() {
    const listEl = document.getElementById("accountsList");
    const fromSelect = document.getElementById("txFromAccount");
    
    try {
        const data = await apiRequest("/api/accounts", "GET");
        activeAccounts = data.accounts || [];
        
        // Clear elements
        listEl.innerHTML = "";
        // Reset option list, leaving first placeholder
        fromSelect.innerHTML = `<option value="" disabled selected>Select source account</option>`;
        
        if (activeAccounts.length === 0) {
            listEl.innerHTML = `
                <div class="empty-state">
                    <p>You have no bank accounts registered yet.</p>
                    <p class="subtitle">Click "+ Open New Account" above to initialize a ledger balance.</p>
                </div>
            `;
            return;
        }
        
        // Fetch balance for each account asynchronously
        for (const account of activeAccounts) {
            let balance = 0;
            try {
                const balData = await apiRequest(`/api/accounts/${account._id}/balance`, "GET");
                balance = balData.balance;
            } catch (err) {
                console.error("Error loading balance for account:", account._id, err);
            }
            
            // Render card
            const card = document.createElement("div");
            card.className = "account-card";
            card.innerHTML = `
                <div class="account-card-header">
                    <span class="label">${account.currency} Checking</span>
                    <span class="badge badge-${account.status}">${account.status}</span>
                </div>
                <div class="account-card-body">
                    <h2>₹${balance.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</h2>
                </div>
                <div class="account-card-footer">
                    <div class="account-id-wrap">
                        <span class="account-id">${account._id}</span>
                        <button class="btn-copy" data-id="${account._id}" title="Copy Account ID">📋</button>
                    </div>
                </div>
            `;
            
            listEl.appendChild(card);
            
            // Add as option in transfer dropdown if active
            if (account.status === "active") {
                const option = document.createElement("option");
                option.value = account._id;
                option.textContent = `Account: ${account._id.substring(0, 8)}... (₹${balance.toLocaleString('en-IN')})`;
                fromSelect.appendChild(option);
            }
        }
        
        // Add copy events
        listEl.querySelectorAll(".btn-copy").forEach(btn => {
            btn.addEventListener("click", (e) => {
                e.stopPropagation();
                const accId = btn.getAttribute("data-id");
                navigator.clipboard.writeText(accId).then(() => {
                    showToast("Copied to Clipboard", `Account ID ${accId.substring(0, 8)}... copied.`, "info");
                });
            });
        });
        
    } catch (err) {
        listEl.innerHTML = `
            <div class="empty-state">
                <p class="error-text">Failed to retrieve accounts</p>
                <p class="subtitle">${err.message}</p>
            </div>
        `;
        throw err;
    }
}

// ============================================================
// AI CHAT FUNCTIONS
// ============================================================

async function sendChatMessage(message) {
    if (!activeAccounts || activeAccounts.length === 0) {
        showToast("No Account", "Please create an account first to use the AI assistant.", "warning");
        return;
    }

    const accountId = activeAccounts[0]._id;
    const token = currentUser.token;

    // Render user message
    renderChatMessage("user", message);

    // Show typing indicator
    const typingEl = renderTypingIndicator();

    try {
        const response = await fetch(`${AI_SERVICE_URL}/chat`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                message: message,
                account_id: accountId,
                thread_id: chatThreadId,
                token: token,
            }),
        });

        const data = await response.json();

        // Remove typing indicator
        if (typingEl && typingEl.parentNode) typingEl.remove();

        if (!response.ok) {
            renderChatMessage("bot", `Error: ${data.detail || "AI service unavailable."}`);
            return;
        }

        chatThreadId = data.thread_id;
        const reply = data.reply;

        // Check if reply contains analytics JSON for chart rendering
        const analyticsMatch = reply.match(/<<<ANALYTICS_JSON>>>(.*?)<<<END_ANALYTICS_JSON>>>/s);
        if (analyticsMatch) {
            const cleanText = reply.replace(/<<<ANALYTICS_JSON>>>.*?<<<END_ANALYTICS_JSON>>>/s, "").trim();
            renderChatMessage("bot", cleanText);
            try {
                const analyticsData = JSON.parse(analyticsMatch[1]);
                renderSpendingChart(analyticsData);
            } catch (e) {
                console.error("Failed to parse analytics JSON:", e);
            }
        } else {
            renderChatMessage("bot", reply);
        }

    } catch (error) {
        if (typingEl && typingEl.parentNode) typingEl.remove();
        renderChatMessage("bot", "I'm having trouble connecting to the AI service. Please make sure the AI server is running on port 8000.");
        console.error("Chat error:", error);
    }
}

function renderChatMessage(role, content, save = true) {
    const container = document.getElementById("chatMessages");
    if (!container) return;
    const bubble = document.createElement("div");
    bubble.className = `chat-bubble ${role === "user" ? "user-bubble" : "bot-bubble"}`;
    bubble.innerHTML = `<p>${formatChatContent(content)}</p>`;
    container.appendChild(bubble);
    container.scrollTop = container.scrollHeight;

    if (save && currentUser) {
        const userId = currentUser._id || currentUser.id || "user";
        const history = JSON.parse(localStorage.getItem(`chat_history_${userId}`) || "[]");
        history.push({ role, content });
        if (history.length > 50) history.splice(0, history.length - 50);
        localStorage.setItem(`chat_history_${userId}`, JSON.stringify(history));
    }
}

function formatChatContent(text) {
    if (!text) return "";
    // Convert markdown-style bold
    let formatted = text.replace(/\*\*(.*?)\*\*/g, "<strong>$1</strong>");
    // Convert newlines to <br>
    formatted = formatted.replace(/\n/g, "<br>");
    // Convert ₹ amounts to styled spans
    formatted = formatted.replace(/₹([\d,]+)/g, '<span style="color: var(--success); font-weight: 700;">₹$1</span>');
    return formatted;
}

function renderTypingIndicator() {
    const container = document.getElementById("chatMessages");
    const bubble = document.createElement("div");
    bubble.className = "chat-bubble bot-bubble";
    bubble.id = "typingIndicator";
    bubble.innerHTML = `<div class="typing-indicator"><span></span><span></span><span></span></div>`;
    container.appendChild(bubble);
    container.scrollTop = container.scrollHeight;
    return bubble;
}

function renderSpendingChart(data) {
    const container = document.getElementById("chatMessages");
    const chartWrapper = document.createElement("div");
    chartWrapper.className = "chart-container";

    const canvas = document.createElement("canvas");
    const chartId = `chart-${Date.now()}`;
    canvas.id = chartId;
    chartWrapper.appendChild(canvas);
    container.appendChild(chartWrapper);
    container.scrollTop = container.scrollHeight;

    const analytics = data.analytics || data;
    const categories = analytics.map(item => item.category);
    const amounts = analytics.map(item => item.total);

    const colors = [
        "#7c4dff", "#448aff", "#00e676", "#ff6d00",
        "#f50057", "#00b0ff", "#ffea00", "#76ff03",
        "#e040fb", "#ff3d00",
    ];

    new Chart(canvas, {
        type: "pie",
        data: {
            labels: categories,
            datasets: [{
                data: amounts,
                backgroundColor: colors.slice(0, categories.length),
                borderColor: "rgba(10, 13, 20, 0.8)",
                borderWidth: 2,
            }],
        },
        options: {
            responsive: true,
            maintainAspectRatio: true,
            plugins: {
                legend: {
                    position: "bottom",
                    labels: {
                        color: "#8a99ad",
                        font: { family: "Plus Jakarta Sans", size: 11 },
                        padding: 12,
                        usePointStyle: true,
                        pointStyle: "circle",
                    },
                },
                tooltip: {
                    backgroundColor: "rgba(18, 22, 32, 0.95)",
                    titleColor: "#f1f3f9",
                    bodyColor: "#8a99ad",
                    borderColor: "rgba(255,255,255,0.08)",
                    borderWidth: 1,
                    padding: 12,
                    bodyFont: { family: "Plus Jakarta Sans" },
                    callbacks: {
                        label: function(context) {
                            return ` ₹${context.parsed.toLocaleString("en-IN")}`;
                        },
                    },
                },
            },
        },
    });
}


// ============================================================
// ADMIN DASHBOARD FUNCTIONS
// ============================================================

function checkAdminLogin() {
    if (!currentUser) return;

    const isBank = currentUser.name.toLowerCase() === 'bank' || currentUser.email === 'bank@harshbank.com';

    if (isBank) {
        // Hide normal dashboard, show admin dashboard
        document.getElementById("dashboardView").classList.remove("active");
        document.getElementById("adminView").classList.add("active");

        // Update nav badge
        const roleBadge = document.getElementById("sidebarRoleBadge");
        const navUserRole = document.getElementById("navUserRole");
        roleBadge.textContent = "Bank";
        roleBadge.className = "badge badge-admin";
        navUserRole.textContent = "Bank Administrator";

        fetchLoansDisbursed();
        fetchUsersLoans();
    } else {
        // Normal customer dashboard
        document.getElementById("dashboardView").classList.add("active");
        document.getElementById("adminView").classList.remove("active");
    }
}

async function fetchLoansDisbursed() {
    const tbody = document.getElementById("loansTableBody");

    try {
        const data = await apiRequest("/api/system/loans-disbursed", "GET");
        const loans = data.loans || [];

        // Update stats
        const totalDisbursed = loans.reduce((sum, loan) => sum + (loan.ammount || 0), 0);
        document.getElementById("statTotalDisbursed").textContent =
            `₹${totalDisbursed.toLocaleString("en-IN", { minimumFractionDigits: 2 })}`;
        document.getElementById("statTotalLoans").textContent = loans.length.toString();

        if (loans.length === 0) {
            tbody.innerHTML = `<tr><td colspan="5" class="empty-table">No loan disbursements recorded yet.</td></tr>`;
            return;
        }

        tbody.innerHTML = loans.map(loan => {
            const date = new Date(loan.createdAt).toLocaleDateString("en-IN", {
                day: "2-digit", month: "short", year: "numeric",
                hour: "2-digit", minute: "2-digit",
            });
            const statusClass = loan.transactionStatus === "completed" ? "status-completed" :
                                loan.transactionStatus === "pending" ? "status-pending" : "status-failed";
            return `
                <tr>
                    <td><strong>${loan.recipientName || "Unknown"}</strong></td>
                    <td>${loan.recipientEmail || "—"}</td>
                    <td style="font-weight:700; color: var(--success);">₹${(loan.ammount || 0).toLocaleString("en-IN")}</td>
                    <td><span class="status-badge ${statusClass}">${loan.transactionStatus || "unknown"}</span></td>
                    <td style="color: var(--text-secondary); font-size: 12px;">${date}</td>
                </tr>
            `;
        }).join("");

    } catch (error) {
        tbody.innerHTML = `<tr><td colspan="5" class="empty-table">Failed to load loan records: ${error.message}</td></tr>`;
    }
}

async function fetchUsersLoans() {
    const tbody = document.getElementById("usersTableBody");
    if (!tbody) return;

    try {
        const data = await apiRequest("/api/system/users-loans", "GET");
        const users = data.users || [];

        if (users.length === 0) {
            tbody.innerHTML = `<tr><td colspan="6" class="empty-table">No customer accounts registered yet.</td></tr>`;
            return;
        }

        tbody.innerHTML = users.map(user => {
            let statusBadge = "";
            let actionBtn = "";

            if (user.loanStatus === "Granted") {
                statusBadge = `<span class="status-badge status-completed">Granted (₹${user.loanAmount.toLocaleString("en-IN")})</span>`;
                actionBtn = `<button class="btn btn-outline btn-sm" disabled style="opacity: 0.5;">Granted</button>`;
            } else if (user.loanStatus === "Eligible") {
                statusBadge = `<span class="status-badge status-pending">Eligible</span>`;
                actionBtn = `<button class="btn btn-primary btn-sm btn-grant-action" data-account="${user.accountId}">Grant Loan</button>`;
            } else {
                statusBadge = `<span class="status-badge status-failed">Ineligible (Rejected)</span>`;
                actionBtn = `<button class="btn btn-secondary btn-sm btn-grant-action" data-account="${user.accountId}">Force Grant</button>`;
            }

            return `
                <tr>
                    <td><strong>${user.name}</strong></td>
                    <td>${user.email}</td>
                    <td><span style="font-family: monospace; font-size: 11px;">${user.accountId}</span></td>
                    <td style="font-weight: 600;">₹${user.creditVolume.toLocaleString("en-IN")}</td>
                    <td>${statusBadge}</td>
                    <td>${actionBtn}</td>
                </tr>
            `;
        }).join("");

        // Add action listener to pre-fill the form and focus on amount
        tbody.querySelectorAll(".btn-grant-action").forEach(btn => {
            btn.addEventListener("click", () => {
                const accountId = btn.getAttribute("data-account");
                document.getElementById("adminLoanToAccount").value = accountId;
                document.getElementById("adminLoanAmount").value = "10000"; // default pre-fill
                document.getElementById("adminLoanAmount").focus();
                showToast("Pre-filled", "Recipient account ID pre-filled in the form.", "info");
            });
        });

    } catch (error) {
        tbody.innerHTML = `<tr><td colspan="6" class="empty-table">Failed to load user records: ${error.message}</td></tr>`;
    }
}

// ============================================================
// RESIZABLE DASHBOARD PARTITIONS (Pointer Events + localStorage)
// ============================================================
function initResizablePartitions() {
    const grid = document.querySelector(".dashboard-grid");
    const profileCard = document.querySelector(".profile-card");
    const chatPanel = document.getElementById("chatPanel");
    const accountsPanel = document.getElementById("accountsPanel");
    const resizerX = document.getElementById("dashboardResizerX");
    const sidebarResizerY = document.getElementById("sidebarResizerY");
    const mainResizerY = document.getElementById("mainResizerY");
    const chatResizeGrip = document.getElementById("chatResizeGrip");
    const aiExpandBtn = document.getElementById("aiExpandBtn");

    if (!grid) return;

    const STORAGE_KEY = "hb_layout_sizes_v1";
    const loadSizes = () => {
        try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}"); }
        catch { return {}; }
    };
    const saveSizes = (patch) => {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...loadSizes(), ...patch }));
        } catch { /* ignore quota errors */ }
    };
    const clamp = (val, min, max) => Math.max(min, Math.min(max, val));

    // Restore persisted partition sizes
    const saved = loadSizes();
    if (saved.sidebarWidth) {
        grid.style.setProperty("--sidebar-width", `${clamp(saved.sidebarWidth, 260, 760)}px`);
    }
    if (saved.chatHeight && chatPanel) {
        chatPanel.style.setProperty("--chat-height", `${clamp(saved.chatHeight, 280, Math.round(window.innerHeight * 0.88))}px`);
    }
    if (saved.profileHeight && profileCard) {
        profileCard.style.height = `${clamp(saved.profileHeight, 140, 520)}px`;
        profileCard.style.overflow = "auto";
    }
    if (saved.accountsHeight && accountsPanel) {
        accountsPanel.style.height = `${clamp(saved.accountsHeight, 180, 760)}px`;
    }

    function bindDrag(handle, axis, onStart, onMove, onReset) {
        if (!handle) return;
        handle.addEventListener("dblclick", () => onReset?.());
        handle.addEventListener("pointerdown", (e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            handle.classList.add("is-dragging");
            document.body.classList.add(axis === "x" ? "is-resizing-x" : "is-resizing-y");
            const startState = onStart(e);
            const move = (ev) => onMove(ev, startState);
            const up = () => {
                handle.classList.remove("is-dragging");
                document.body.classList.remove("is-resizing-x", "is-resizing-y");
                window.removeEventListener("pointermove", move);
                window.removeEventListener("pointerup", up);
            };
            window.addEventListener("pointermove", move);
            window.addEventListener("pointerup", up);
        });
    }

    // 1. Sidebar (Profile + AI) <-> Main Area width
    bindDrag(
        resizerX,
        "x",
        (e) => ({
            startX: e.clientX,
            startW: grid.querySelector(".dashboard-sidebar")?.getBoundingClientRect().width || 360,
        }),
        (ev, s) => {
            const maxW = Math.min(760, Math.max(360, window.innerWidth - 360));
            const nextW = clamp(Math.round(s.startW + (ev.clientX - s.startX)), 260, maxW);
            grid.style.setProperty("--sidebar-width", `${nextW}px`);
            saveSizes({ sidebarWidth: nextW });
        },
        () => {
            grid.style.removeProperty("--sidebar-width");
            saveSizes({ sidebarWidth: null });
        }
    );

    // 2. Profile Card <-> AI Panel vertical split
    bindDrag(
        sidebarResizerY,
        "y",
        (e) => ({
            startY: e.clientY,
            startProfileH: profileCard?.getBoundingClientRect().height || 260,
            startChatH: chatPanel?.getBoundingClientRect().height || 480,
        }),
        (ev, s) => {
            if (!profileCard || !chatPanel) return;
            const dy = ev.clientY - s.startY;
            const nextProfileH = clamp(Math.round(s.startProfileH + dy), 140, 520);
            const appliedDy = nextProfileH - s.startProfileH;
            const nextChatH = clamp(Math.round(s.startChatH - appliedDy), 280, Math.round(window.innerHeight * 0.88));
            profileCard.style.height = `${nextProfileH}px`;
            profileCard.style.overflow = "auto";
            chatPanel.style.setProperty("--chat-height", `${nextChatH}px`);
            saveSizes({ profileHeight: nextProfileH, chatHeight: nextChatH });
        },
        () => {
            if (profileCard) {
                profileCard.style.height = "";
                profileCard.style.overflow = "";
            }
            if (chatPanel) chatPanel.style.removeProperty("--chat-height");
            saveSizes({ profileHeight: null, chatHeight: null });
        }
    );

    // 3. Bottom grip directly on HarshBot AI panel (grow/shrink freely)
    bindDrag(
        chatResizeGrip,
        "y",
        (e) => ({
            startY: e.clientY,
            startChatH: chatPanel?.getBoundingClientRect().height || 480,
        }),
        (ev, s) => {
            if (!chatPanel || chatPanel.classList.contains("is-expanded")) return;
            const nextChatH = clamp(Math.round(s.startChatH + (ev.clientY - s.startY)), 280, Math.round(window.innerHeight * 0.88));
            chatPanel.style.setProperty("--chat-height", `${nextChatH}px`);
            saveSizes({ chatHeight: nextChatH });
        },
        () => {
            if (chatPanel) chatPanel.style.removeProperty("--chat-height");
            saveSizes({ chatHeight: null });
        }
    );

    // 4. My Accounts <-> Transfer Money vertical split
    bindDrag(
        mainResizerY,
        "y",
        (e) => ({
            startY: e.clientY,
            startH: accountsPanel?.getBoundingClientRect().height || 260,
        }),
        (ev, s) => {
            if (!accountsPanel) return;
            const nextH = clamp(Math.round(s.startH + (ev.clientY - s.startY)), 180, 760);
            accountsPanel.style.height = `${nextH}px`;
            saveSizes({ accountsHeight: nextH });
        },
        () => {
            if (accountsPanel) accountsPanel.style.height = "";
            saveSizes({ accountsHeight: null });
        }
    );

    // 5. One-click Expand / Restore for HarshBot AI
    if (aiExpandBtn && chatPanel) {
        aiExpandBtn.addEventListener("click", () => {
            const expanded = chatPanel.classList.toggle("is-expanded");
            aiExpandBtn.textContent = expanded ? "⤡" : "⤢";
            aiExpandBtn.title = expanded ? "Restore AI Chat size" : "Expand AI Chat";
        });
        document.addEventListener("keydown", (e) => {
            if (e.key === "Escape" && chatPanel.classList.contains("is-expanded")) {
                chatPanel.classList.remove("is-expanded");
                aiExpandBtn.textContent = "⤢";
                aiExpandBtn.title = "Expand AI Chat";
            }
        });
    }
}
