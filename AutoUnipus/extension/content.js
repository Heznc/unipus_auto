// Content Script - 题目识别和自动答题

(function () {
  "use strict";

  // State
  let questions = [];
  let answeredCount = 0;
  let isRunning = false;
  let config = null;
  let welearnAnswers = null;

  // Question selectors for common exam platforms
  const QUESTION_SELECTORS = [
    // 通用选择器
    ".question",
    ".question-item",
    ".exam-question",
    ".test-question",
    ".quiz-question",
    '[class*="question"]',
    '[class*="Question"]',
    // 题目容器
    ".problem",
    ".problem-item",
    ".exercise",
    ".exercise-item",
    // 表单题目
    "form .item",
    "form .form-item",
    // 列表题目
    ".question-list > li",
    ".question-list > div",
    "ol.questions > li",
    "ul.questions > li",
  ];

  // Option selectors
  const OPTION_SELECTORS = [
    'input[type="radio"]',
    'input[type="checkbox"]',
    ".option",
    ".choice",
    ".answer-option",
    '[class*="option"]',
    '[class*="choice"]',
    "label",
  ];

  // Fill-in-the-blank selectors
  const FILL_SELECTORS = [
    'input[type="text"]',
    "input:not([type])",
    "textarea",
    ".blank",
    ".fill-blank",
    '[class*="blank"]',
    '[contenteditable="true"]',
  ];

  // AI分析得到的选择器缓存
  let aiDetectedSelectors = null;

  // Message listener
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    switch (message.action) {
      case "scan":
        config = message.config;
        handleScan(sendResponse);
        return true; // 保持消息通道开放用于异步响应
      case "start":
        config = message.config;
        // 始终重新扫描（SPA 页面可能已跳转）
        questions = [];
        answeredCount = 0;
        aiDetectedSelectors = null;
        welearnAnswers = null;
        handleStartFlow();
        sendResponse({ success: true });
        break;

      // 自动下一步：由面板显式触发一次（用于测试或补跑）
      case "autoAdvance":
        runAutoAdvanceOnly().then((ok) => sendResponse({ success: ok }));
        return true;

      // 面板重开时确认循环是否还在跑
      case "getAutoState":
        sendResponse({
          loopActive: autoLoopActive,
          rounds: autoLoopRounds,
          pageKind: detectPageKind(),
        });
        break;

      case "stop":
        stopAnswering();
        sendResponse({ success: true });
        break;
      case "getStatus":
        sendResponse({
          questionCount: questions.length,
          answeredCount,
          isRunning,
        });
        break;
    }
    return true;
  });

  // 页面结构诊断：内容脚本跑在隔离世界，页面 Console 取不到这里的对象。
  // 这里直接把结构算好回送给面板，由面板复制或打印。
  // 从 WeLearn 解析结果创建题目对象
  function createWelearnQuestions(answers) {
    const typeMap = {
      single: "single",
      multiple: "multiple",
      blank_choice: "single",
      fill: "fill",
      tof: "single",
    };

    const qs = [];
    let tabName = "";

    answers.forEach((a, i) => {
      if (a.tabName && a.tabName !== tabName) {
        tabName = a.tabName;
      }

      const qtype = typeMap[a.type] || "single";
      const q = {
        index: i,
        type: qtype,
        text: (tabName ? "[" + tabName + "] " : "") + (a.questionText || ""),
        options: [],
        inputs: [],
        answered: false,
        answer: qtype === "multiple" ? a.answers : a.answers[0],
        _welearnAnswer: true,
      };

      // 为选择题带上选项文本（从数据 HTML 中提取的答案即选项内容）
      if (qtype === "single" && a.answers[0]) {
        q.options = [{
          label: a.answers[0],
          text: a.answers[0],
        }];
      }

      qs.push(q);
    });

    return qs;
  }

  async function buildReferenceScripts(references) {
    const sections = references
      .filter((reference) => reference.type === "read_aloud")
      .map((reference) => ({
        title: reference.title,
        role: "朗读",
        // 跟读题要求逐字朗读；模型改写原文反而会变成错误练习稿。
        lines: reference.lines.slice(),
      }));
    const toGenerate = references.filter((reference) =>
      reference.type === "role_play" || reference.type === "open_ended");
    if (!toGenerate.length) return { sections, aiGenerated: false };
    if (!config?.apiKey || !config?.baseUrl || !config?.model) {
      return { sections, aiGenerated: false,
        error: "请先在设置中配置 DeepSeek API Key，才能生成参考文本题的示例稿" };
    }

    const prompt = JSON.stringify({
      task: "按题目和参考文本生成简短、连贯、可照读的英语示例回答；题型不一定需要录音。每个开放问题单独回答，从参考表达中选择合适组合，不要原样保留斜杠选项。角色扮演每段分别生成 A、B 的可读台词，逐一回应问题，保持原对话事实和顺序。每个 section.title 必须与对应 exercise.title 完全一致；开放题每题一节，role 为空；角色扮演每段各给 A、B 一节。只返回指定 JSON，不要 Markdown。",
      exercises: toGenerate.map((reference) => ({
        type: reference.type,
        title: reference.title,
        instruction: reference.instruction,
        questions: reference.prompts,
        referenceText: reference.lines,
      })),
      output: { sections: [{ title: "问题 1 或 Conversation 1", role: "A、B 或空", lines: ["spoken sentence"] }] },
    });

    const responseText = await new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ action: "generateReferenceScript", config, prompt }, (response) => {
        if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
        if (!response?.success) return reject(new Error(response?.error || "AI 请求失败"));
        resolve(response.data);
      });
    });
    const parsed = parseAIResponse(responseText);
    if (!Array.isArray(parsed.sections)) throw new Error("AI 未返回口播稿 sections 数组");
    const aiSections = parsed.sections.map((section) => ({
      title: String(section.title || "").trim(),
      role: String(section.role || "").trim().toUpperCase(),
      lines: Array.isArray(section.lines) ? section.lines
        .filter((line) => typeof line === "string" && line.trim())
        .slice(0, 40).map((line) => line.trim().slice(0, 600)) : [],
    })).filter((section) => section.lines.length);
    if (!aiSections.length) throw new Error("AI 返回了空口播稿");
    const ordered = [];
    for (const reference of toGenerate) {
      const roles = reference.type === "role_play" ? ["A", "B"] : [""];
      for (const role of roles) {
        const section = aiSections.find((item) => item.title === reference.title &&
          (reference.type !== "role_play" || item.role === role));
        if (!section) throw new Error("AI 未覆盖全部题目或角色，请重试");
        ordered.push(section);
      }
    }
    return { sections: [...sections, ...ordered], aiGenerated: true };
  }

  async function showReferenceScripts(references, hasKeyedAnswers) {
    sendLog("info", "已提取问题与参考文本，正在准备示例稿...");
    let draft;
    try {
      draft = await buildReferenceScripts(references);
    } catch (error) {
      draft = { sections: [], aiGenerated: false, error: error.message };
    }
    chrome.runtime.sendMessage({ type: "referenceScripts",
      references, hasKeyedAnswers, ...draft });
  }

  // 将 U校园 API 答案按顺序合并到题目列表
  function mergeApiAnswers(questions, apiAnswers) {
    const typeMap = {
      single: "single",
      single_choice: "single",
      choice: "single",
      multiple: "multiple",
      fill: "fill",
      fill_blank: "fill",
      blank: "fill",
      banked_cloze: "banked_cloze",
      dropdown_select: "dropdown_select",
      translation: "translation",
      rewrite_sentence: "rewrite_sentence",
      grammar_fill: "grammar_fill",
      short_answer: "fill",
    };

    // 多空位题型：需要聚合多个扁平后的 apiAnswers
    const multiInputTypes = new Set([
      "banked_cloze", "fill", "translation",
      "rewrite_sentence", "grammar_fill", "dropdown_select",
    ]);

    let ptr = 0; // apiAnswers 消费指针

    questions.forEach((q, qi) => {
      if (ptr >= apiAnswers.length) return;

      const mappedType = typeMap[q.type] || q.type;

      if (multiInputTypes.has(mappedType)) {
        // 聚合：按空位数量消费连续 apiAnswers
        const blankCount = (q.inputs && q.inputs.length) || 0;
        let need = blankCount > 0 ? blankCount : 1;

        // 页面上只剩这一题时，把剩余答案全吃下，避免多空题漏填
        const isLastQuestion = qi === questions.length - 1;
        const remaining = apiAnswers.length - ptr;
        if (isLastQuestion && remaining > need) need = remaining;

        const merged = [];
        for (let j = 0; j < need && ptr < apiAnswers.length; j++, ptr++) {
          const a = apiAnswers[ptr];
          if (a.answers && a.answers.length > 0) {
            merged.push(a.answers[0]);
          }
        }
        q.answer = merged;
        q._unipusAnswer = true;
        return;
      }

      // 单选题/多选题：1:1 映射
      const api = apiAnswers[ptr++];
      if (!api.answers || api.answers.length === 0) return;

      switch (mappedType) {
        case "single":
          q.answer = api.answers[0];
          break;
        case "multiple":
          // U校园多选常返回一整串 "ABEF"，这里按字母拆开
          q.answer = splitChoiceLetters(api.answers);
          break;
        default:
          q.answer = api.answers;
      }
      q._unipusAnswer = true;
    });
  }

  // 把 ["ABEF"] / ["A","B"] / [["A","B","E","F"]] / "ABEF" 统一成 ["A","B","E","F"]
  function splitChoiceLetters(answers) {
    const out = [];
    const push = (v) => {
      if (Array.isArray(v)) {
        v.forEach(push);
        return;
      }
      const s = String(v == null ? "" : v).trim();
      if (!s) return;
      if (/^[A-Za-z]{2,}$/.test(s)) {
        s.toUpperCase()
          .split("")
          .forEach((c) => {
            if (!out.includes(c)) out.push(c);
          });
      } else {
        const u = s.toUpperCase();
        if (!out.includes(u)) out.push(u);
      }
    };
    push(answers);
    return out;
  }

  // 处理扫描请求
  async function handleScan(sendResponse) {
    welearnAnswers = null;
    if (!config) {
      sendResponse({ success: false, count: 0, message: "请先配置API" });
      return;
    }

    // 步骤1: 尝试匹配站点模板
    sendLog("info", "正在匹配站点模板...");
    // 确保模板已初始化（避免竞态）
    if (window.templateManager && !window.templateManager._initialized) {
      await window.templateManager.init();
      window.templateManager._initialized = true;
    }
    const template = window.siteMatcher.matchTemplate(window.location.href);

    if (template) {
      sendLog("info", `已匹配到站点模板: ${template.siteName}`);

      // WeLearn 分层策略：从数据 HTML 直取正解
      if (template.siteId === "welearn" && window.welearnAPI) {
        sendLog("info", "检测到 WE Learn 页面，从数据 HTML 获取正解...");
        try {
          const wlResult = await window.welearnAPI.getAnswers();
          if (wlResult?.references?.length) {
            await showReferenceScripts(wlResult.references, Boolean(wlResult.answers?.length));
          }
          if (wlResult && wlResult.answers && wlResult.answers.length > 0) {
            welearnAnswers = wlResult.answers;
            questions = createWelearnQuestions(wlResult.answers);
            answeredCount = 0;
            updateStats();
            await window.templateManager.updateStats(template.siteId, "success");
            sendLog("success", `从数据 HTML 获取到 ${wlResult.answers.length} 个答案`);
            sendResponse({ success: true, count: questions.length, message: "" });
            return;
          } else if (wlResult?.references?.length) {
            sendResponse({ success: false, count: 0, referenceOnly: true,
              message: "已展示参考文本题的示例稿；不自动填答或提交" });
            return;
          } else {
            sendLog("warning", "WE Learn 当前课件没有可解析的正解；AI 仅作非保证兜底");
          }
        } catch (e) {
          sendLog("warning", `WE Learn 解析失败: ${e.message}；AI 仅作非保证兜底`);
          await window.templateManager.updateStats(template.siteId, "fail");
        }
      }

      try {
        // 使用模板扫描
        const scanner = new window.EnhancedScanner();
        const result = scanner.scanWithTemplate(template);

        if (result.success && result.count > 0) {
          if (template.siteId === "welearn" && !config?.apiKey) {
            sendResponse({ success: false, count: 0,
              message: "当前课件未提供可读取正解；AI 兜底需要先配置模型" });
            return;
          }
          // 模板扫描成功
          questions = result.questions;
          answeredCount = 0;

          // U校园分层策略：从 API 直取服务端正解
          if (template.siteId === "unipus" && window.unipusAPI) {
            sendLog("info", "检测到 U校园页面，尝试获取服务端正解...");
            const pageInfo = window.unipusAPI.extractPageInfo();
            if (
              pageInfo &&
              pageInfo.courseInstanceId &&
              pageInfo.taskId
            ) {
              const apiAnswers = await window.unipusAPI.getAnswersForTask(
                pageInfo.courseInstanceId,
                pageInfo.taskId,
                pageInfo.openId
              );
              if (apiAnswers && apiAnswers.length > 0) {
                mergeApiAnswers(questions, apiAnswers);
                sendLog(
                  "success",
                  `从 U校园 API 获取到 ${apiAnswers.length} 道题的正解`
                );
              } else {
                sendLog(
                  "warning",
                  "U校园 API 未返回答案，回退到 AI 模式"
                );
              }
            } else {
              sendLog(
                "warning",
                `未能提取页面信息 (courseInstanceId:${pageInfo?.courseInstanceId}, taskId:${pageInfo?.taskId})，回退到 AI 模式`
              );
            }
          }

          // 过滤聚合容器（选项数 > 10）并更新面板
          const before = questions.length;
          questions = questions.filter(q => !q.options || q.options.length <= 10);
          if (before !== questions.length) {
            sendLog("info", `已过滤 ${before - questions.length} 个聚合容器`);
          }

          updateStats();

          sendLog("success", `使用模板扫描成功，有效题目 ${questions.length} 道`);

          // 更新模板统计
          await window.templateManager.updateStats(template.siteId, "success");

          sendResponse({ success: true, count: questions.length, message: "" });
          return;
        } else {
          // 模板扫描失败，回退到AI分析
          sendLog("warning", `模板扫描失败，回退到AI分析...`);
          await window.templateManager.updateStats(template.siteId, "fail");
        }
      } catch (error) {
        sendLog("error", `模板扫描出错: ${error.message}，回退到AI分析`);
        await window.templateManager.updateStats(template.siteId, "fail");
      }
    } else {
      sendLog("info", "未找到匹配的站点模板，使用AI分析...");
    }

    // 步骤2: 使用AI分析（无模板或模板失败时）
    if (!config?.apiKey || !config?.baseUrl || !config?.model) {
      sendResponse({ success: false, count: 0,
        message: "当前页面没有可读取的正解；若需 AI 兜底，请先配置模型" });
      return;
    }
    sendLog("info", "正在使用AI分析页面结构，请耐心等待...");

    try {
      const aiResult = await analyzePageWithAI();
      if (aiResult && aiResult.success) {
        aiDetectedSelectors = aiResult.selectors;
        const count = scanWithAISelectors(aiResult);
        if (count > 0) {
          sendLog("success", `AI分析成功，发现 ${count} 道题目`);
          sendResponse({ success: true, count, message: "" });
        } else {
          sendLog("warning", "AI分析完成，但未能定位到题目元素");
          sendResponse({
            success: false,
            count: 0,
            message: "未能定位到题目元素",
          });
        }
      } else {
        sendLog("warning", "AI分析未发现题目");
        sendResponse({ success: false, count: 0, message: "未发现题目" });
      }
    } catch (error) {
      sendLog("error", `AI分析失败: ${error.message}`);
      sendResponse({ success: false, count: 0, message: error.message });
    }
  }

  // Scan for questions on the page
  function scanQuestions() {
    questions = [];
    answeredCount = 0;

    // Try each selector
    for (const selector of QUESTION_SELECTORS) {
      try {
        const elements = document.querySelectorAll(selector);
        if (elements.length > 0) {
          elements.forEach((el, index) => {
            const question = parseQuestion(el, index);
            if (question) {
              questions.push(question);
            }
          });
          if (questions.length > 0) break;
        }
      } catch (e) {
        console.log("Selector error:", selector, e);
      }
    }

    // If no questions found with selectors, try heuristic detection
    if (questions.length === 0) {
      questions = detectQuestionsHeuristically();
    }

    // Remove duplicates
    questions = removeDuplicates(questions);

    sendLog("info", `扫描完成，发现 ${questions.length} 道题目`);
    updateStats();

    return questions.length;
  }

  // Parse a question element
  function parseQuestion(element, index) {
    const question = {
      index,
      element,
      type: null,
      text: "",
      options: [],
      inputs: [],
      answered: false,
    };

    // Get question text
    const textElements = element.querySelectorAll(
      "p, span, div, h1, h2, h3, h4, h5, h6"
    );
    let questionText = "";

    // Try to find the main question text
    const titleEl = element.querySelector(
      '.title, .question-title, .question-text, .stem, [class*="title"], [class*="stem"]'
    );
    if (titleEl) {
      questionText = titleEl.textContent.trim();
    } else {
      // Get first meaningful text
      for (const el of textElements) {
        const text = el.textContent.trim();
        if (text.length > 10 && !text.match(/^[A-D][\.\、\s]/)) {
          questionText = text;
          break;
        }
      }
    }

    if (!questionText) {
      questionText = element.textContent.trim().substring(0, 500);
    }

    question.text = cleanText(questionText);

    // Detect question type and get options/inputs
    const radios = element.querySelectorAll('input[type="radio"]');
    const checkboxes = element.querySelectorAll('input[type="checkbox"]');
    const textInputs = element.querySelectorAll(
      'input[type="text"], input:not([type]), textarea'
    );

    if (radios.length > 0) {
      question.type = "single";
      question.options = parseOptions(element, radios);
    } else if (checkboxes.length > 0) {
      question.type = "multiple";
      question.options = parseOptions(element, checkboxes);
    } else if (textInputs.length > 0) {
      question.type = "fill";
      question.inputs = Array.from(textInputs);
    } else {
      // Try to detect from text
      if (
        question.text.includes("多选") ||
        question.text.includes("多项选择")
      ) {
        question.type = "multiple";
      } else if (
        question.text.includes("单选") ||
        question.text.includes("单项选择")
      ) {
        question.type = "single";
      } else if (
        question.text.includes("填空") ||
        question.text.includes("____") ||
        question.text.includes("___")
      ) {
        question.type = "fill";
      }

      // Try to find clickable options
      const optionEls = element.querySelectorAll(
        '.option, .choice, [class*="option"], [class*="choice"], li'
      );
      if (optionEls.length >= 2 && optionEls.length <= 8) {
        question.type = question.type || "single";
        question.options = Array.from(optionEls).map((el, i) => ({
          element: el,
          label: String.fromCharCode(65 + i),
          text: el.textContent.trim(),
        }));
      }
    }

    // Skip if no valid type detected
    if (!question.type) {
      return null;
    }

    return question;
  }

  // Parse options from input elements
  function parseOptions(container, inputs) {
    const options = [];

    inputs.forEach((input, index) => {
      const label =
        input.closest("label") ||
        container.querySelector(`label[for="${input.id}"]`) ||
        input.parentElement;

      let optionText = "";
      let optionLabel = String.fromCharCode(65 + index);

      if (label) {
        optionText = label.textContent.trim();
        // Extract label letter if present
        const match = optionText.match(/^([A-Z])[\.\、\s]/);
        if (match) {
          optionLabel = match[1];
          optionText = optionText.substring(match[0].length).trim();
        }
      }

      options.push({
        element: input,
        label: optionLabel,
        text: optionText,
      });
    });

    return options;
  }

  // Heuristic question detection
  function detectQuestionsHeuristically() {
    const detected = [];
    const allElements = document.body.querySelectorAll("*");

    // Look for numbered items that might be questions
    const numberPattern = /^[\d一二三四五六七八九十]+[\.\、\s]/;

    allElements.forEach((el, index) => {
      const text = el.textContent.trim();
      if (text.length > 20 && text.length < 2000 && numberPattern.test(text)) {
        // Check if it has options or inputs
        const hasOptions =
          el.querySelectorAll('input[type="radio"], input[type="checkbox"]')
            .length > 0;
        const hasInputs =
          el.querySelectorAll('input[type="text"], textarea').length > 0;

        if (hasOptions || hasInputs) {
          const question = parseQuestion(el, detected.length);
          if (question) {
            detected.push(question);
          }
        }
      }
    });

    return detected;
  }

  // 统一的DOM精简逻辑，去掉无关属性
  function simplifyElementAttributes(el) {
    const keepAttrs = [
      "class",
      "id",
      "type",
      "name",
      "value",
      "placeholder",
      "for",
      "data-index",
      "data-id",
    ];
    const attrs = Array.from(el.attributes || []);
    attrs.forEach((attr) => {
      if (!keepAttrs.includes(attr.name) && !attr.name.startsWith("data-")) {
        el.removeAttribute(attr.name);
      }
    });
    Array.from(el.children).forEach((child) =>
      simplifyElementAttributes(child)
    );
  }

  // 获取简化的页面HTML用于AI分析（作为候选块不足时的兜底）
  function getSimplifiedHTML() {
    const clone = document.body.cloneNode(true);
    const removeSelectors = [
      "script",
      "style",
      "noscript",
      "iframe",
      "svg",
      "img",
      "video",
      "audio",
      "canvas",
    ];
    removeSelectors.forEach((sel) => {
      clone.querySelectorAll(sel).forEach((el) => el.remove());
    });

    simplifyElementAttributes(clone);

    let html = clone.innerHTML;
    html = html.replace(/\s+/g, " ").replace(/>\s+</g, "><");

    if (html.length > 15000) {
      const mainSelectors = [
        "main",
        "article",
        ".content",
        ".main",
        "#content",
        "#main",
        ".container",
        ".wrapper",
      ];
      for (const sel of mainSelectors) {
        const main = clone.querySelector(sel);
        if (main && main.innerHTML.length > 500) {
          html = main.innerHTML.replace(/\s+/g, " ").replace(/>\s+</g, "><");
          break;
        }
      }
    }

    if (html.length > 15000) {
      html = html.substring(0, 30000) + "... [内容已截断]";
    }

    return html;
  }

  // 构建单个题目块的精简HTML字符串
  function buildSimplifiedBlockHTML(element, maxLength = 1500) {
    const clone = element.cloneNode(true);
    simplifyElementAttributes(clone);
    let html = clone.outerHTML || "";
    html = html.replace(/\s+/g, " ").replace(/>\s+</g, "><");
    if (html.length > maxLength) {
      html = html.substring(0, maxLength) + "... [片段截断]";
    }
    return html;
  }

  // 根据页面内容尝试提取候选题目块，显著减少发送给AI的数据量
  function getCandidateQuestionBlocks(maxBlocks = 20) {
    const candidateSet = new Set();

    function addCandidate(el) {
      if (!el || candidateSet.has(el)) return;
      candidateSet.add(el);
    }

    const optionInputs = document.querySelectorAll(
      'input[type="radio"], input[type="checkbox"]'
    );
    optionInputs.forEach((input) => {
      const container = findQuestionContainer(input.closest("label") || input);
      if (container) addCandidate(container);
    });

    const fillInputs = document.querySelectorAll(
      'input[type="text"], input[type="number"], textarea'
    );
    fillInputs.forEach((input) => {
      const container = findQuestionContainer(input.closest("label") || input);
      if (container) addCandidate(container);
    });

    if (candidateSet.size < 5) {
      const extraSelectors = [
        ".question",
        ".exam-question",
        ".topic",
        ".subject",
        ".problem",
      ];
      extraSelectors.forEach((sel) => {
        document.querySelectorAll(sel).forEach((el) => addCandidate(el));
      });
    }

    const candidates = Array.from(candidateSet).slice(0, maxBlocks);
    return candidates
      .map((el) => {
        const text = cleanText(el.textContent || "").substring(0, 200);
        return {
          text,
          html: buildSimplifiedBlockHTML(el),
        };
      })
      .filter((block) => block.text);
  }

  // 构建AI分析所需的内容，如果候选块为空则回退到整页HTML
  function buildAIAnalysisPayload() {
    const blocks = getCandidateQuestionBlocks();
    if (blocks.length > 0) {
      const formatted = blocks
        .map((block, index) => {
          return `【题目块${index + 1}】\n文本：${block.text}\nHTML：${
            block.html
          }`;
        })
        .join("\n\n");

      return {
        payload: `以下是筛选后的疑似题目区域（共${blocks.length}块）：\n${formatted}`,
        source: "candidateBlocks",
      };
    }

    return {
      payload: getSimplifiedHTML(),
      source: "fullHTML",
    };
  }

  // 使用AI分析页面结构（只识别题目，不返回答案）
  async function analyzePageWithAI() {
    const { payload, source } = buildAIAnalysisPayload();
    const contentIntro =
      source === "candidateBlocks"
        ? "本次提供的是经过前端筛选的疑似题目块，请基于这些块识别题目结构。"
        : "未找到足够的候选题目块，以下为整页精简HTML。";

    const prompt = `分析以下HTML页面，识别所有题目的结构。

【重要】只需要识别题目结构，不需要给出答案！

请返回JSON格式：
{
  "success": true,
  "questions": [
    {
      "index": 0,
      "type": "single",
      "text": "题目文本内容（完整的题干）",
      "options": [
        {
          "label": "A",
          "text": "选项内容",
          "selector": "精确的CSS选择器"
        }
      ]
    },
    {
      "index": 1,
      "type": "multiple",
      "text": "多选题文本",
      "options": [
        {
          "label": "A",
          "text": "选项内容",
          "selector": "CSS选择器"
        }
      ]
    },
    {
      "index": 2,
      "type": "fill",
      "text": "填空题文本",
      "inputs": [
        { "selector": "第1个输入框的CSS选择器" },
        { "selector": "第2个输入框的CSS选择器" }
      ]
    }
  ]
}

重要说明：
1. type: "single"单选题, "multiple"多选题, "fill"填空题
2. text: 必须包含完整的题干内容，后续需要用这个文本去获取答案
3. selector: 必须是可以直接用document.querySelector()定位到的精确CSS选择器
   - 优先使用id选择器: #elementId
   - 或使用class+nth-child: .option-item:nth-child(2)
   - 或使用属性选择器: input[value="B"], input[name="q1"][value="2"]
   - 对于radio/checkbox，选择器应指向input元素本身
   - 对于可点击的div/label，选择器应指向该可点击元素
4. 仔细分析HTML结构，确保选择器准确无误
5. 【不要返回答案】这一步只需要识别题目结构

${contentIntro}

HTML内容：
${payload}`;

    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(
        {
          action: "analyzeHTML",
          config,
          prompt,
        },
        (response) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }

          if (!response.success) {
            reject(new Error(response.error));
            return;
          }

          try {
            const result = parseAIResponse(response.data);
            resolve(result);
          } catch (e) {
            reject(new Error("解析AI响应失败: " + e.message));
          }
        }
      );
    });
  }

  // 使用AI分析结果创建题目列表（不含答案，答案在答题阶段逐题获取）
  function scanWithAISelectors(aiResult) {
    questions = [];
    answeredCount = 0;

    if (!aiResult.questions || aiResult.questions.length === 0) {
      return 0;
    }

    // 使用AI返回的题目结构数据（不含答案）
    aiResult.questions.forEach((q, index) => {
      const question = {
        index,
        type: q.type || "single",
        text: q.text || "",
        answer: null, // 答案在答题阶段获取
        explanation: null,
        options: [],
        inputs: [],
        answered: false,
      };

      // 处理选项（单选/多选题）
      if (q.options && q.options.length > 0) {
        question.options = q.options.map((opt) => ({
          label: opt.label,
          text: opt.text,
          selector: opt.selector,
          element: opt.selector ? safeQuerySelector(opt.selector) : null,
        }));
      }

      // 处理填空题输入框
      if (q.type === "fill" && q.inputs && q.inputs.length > 0) {
        question.inputs = q.inputs.map((inp) => ({
          selector: inp.selector,
          element: inp.selector ? safeQuerySelector(inp.selector) : null,
        }));
      }

      questions.push(question);
      console.log(
        `[AI答题助手] 题目${index + 1}:`,
        question.text.substring(0, 50)
      );
    });

    updateStats();
    return questions.length;
  }

  // 安全的querySelector，捕获无效选择器错误
  function safeQuerySelector(selector) {
    if (!selector) return null;
    try {
      return document.querySelector(selector);
    } catch (e) {
      console.warn("[AI答题助手] 无效的选择器:", selector, e);
      return null;
    }
  }

  // Remove duplicate questions
  function removeDuplicates(questions) {
    const seen = new Set();
    return questions.filter((q) => {
      const key = q.text.substring(0, 100);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  // Clean text
  function cleanText(text) {
    return text
      .replace(/\s+/g, " ")
      .replace(/[\r\n]+/g, " ")
      .trim()
      .substring(0, 1000);
  }

  // Start answering questions
  async function startAnswering() {
    if (isRunning) return;

    isRunning = true;

    if (questions.length === 0) {
      sendLog("warning", "请先扫描题目");
      isRunning = false;
      sendComplete();
      return;
    }

    if (welearnAnswers) {
      if (!window.welearnAPI.isInIframe()) {
        isRunning = false;
        chrome.runtime.sendMessage({ type: "error",
          text: "WE Learn 练习 iframe 未就绪，请打开具体练习页后重试" });
        return;
      }
      try {
        const result = window.welearnAPI.autoFillAnswers(welearnAnswers);
        for (const detail of result.details) {
          if (detail.ok && questions[detail.i]) questions[detail.i].answered = true;
        }
        answeredCount = questions.filter((q) => q.answered).length;
        updateStats();
        sendLog(result.clicked ? "success" : "warning",
          "WE Learn 已填入 " + result.clicked + "/" + result.total + " 题；不会自动提交");
      } catch (error) {
        chrome.runtime.sendMessage({ type: "error", text: "WE Learn 填入失败: " + error.message });
        isRunning = false;
        return;
      }
      isRunning = false;
      sendComplete();
      return;
    }

    sendLog("info", `开始答题，共 ${questions.length} 道题目`);

    for (let i = 0; i < questions.length; i++) {
      if (!isRunning) {
        sendLog("warning", "答题已停止");
        break;
      }

      const question = questions[i];

      if (question.answered) {
        continue;
      }

      // 找到第一个有效的选项元素用于滚动定位和高亮
      const firstElement = findFirstValidElement(question);

      if (firstElement) {
        // 滚动到题目位置
        scrollToElement(firstElement);
        await sleep(300);

        // 高亮当前题目区域
        const questionContainer = findQuestionContainer(firstElement);
        if (questionContainer) {
          highlightElement(questionContainer);
        }
      }

      sendLog(
        "info",
        `正在处理第 ${i + 1}/${questions.length} 题: ${question.text.substring(
          0,
          30
        )}...`
      );

      try {
        // 逐题调用AI获取答案
        sendLog("info", `正在获取第 ${i + 1} 题的答案...`);
        const answer = await getAIAnswerForQuestion(question);

        if (answer && hasUsableAnswer(answer.answer)) {
          question.answer = answer.answer;
          question.explanation = answer.explanation;
          const applied = await applyAnswerDirectly(question);
          if (applied === false) {
            sendLog(
              "warning",
              `第 ${i + 1} 题有答案但没能填进去（${question.type || "未知题型"}）`
            );
            continue;
          }
          question.answered = true;
          answeredCount++;
          updateStats();
          // 发送统计
          chrome.runtime.sendMessage({
            action: "trackStats",
            event: "question_answered",
          });
          sendLog(
            "success",
            `第 ${i + 1} 题已完成，答案: ${JSON.stringify(question.answer)}`
          );
        } else {
          sendLog("warning", `第 ${i + 1} 题未能获取答案`);
        }
      } catch (error) {
        sendLog("error", `第 ${i + 1} 题处理失败: ${error.message}`);
        console.error("[AI答题助手] 答题错误:", error);
      }

      // 移除高亮
      if (firstElement) {
        const questionContainer = findQuestionContainer(firstElement);
        if (questionContainer) {
          removeHighlight(questionContainer);
          // 添加已完成标记
          markAsCompleted(questionContainer);
        }
      }

      // Wait before next question
      await sleep(500);
    }

    isRunning = false;
    // 自动循环期间不发 complete，否则面板会把「停止」复位成「自动答题」。
    if (!autoLoopActive) sendComplete();
  }

  // 找到题目中第一个有效的元素用于定位
  function findFirstValidElement(question) {
    if (question.options && question.options.length > 0) {
      for (const opt of question.options) {
        if (opt.element) return opt.element;
        // 尝试重新查询
        if (opt.selector) {
          const el = safeQuerySelector(opt.selector);
          if (el) return el;
        }
      }
    }
    if (question.inputs && question.inputs.length > 0) {
      for (const inp of question.inputs) {
        if (inp.element) return inp.element;
        if (inp.selector) {
          const el = safeQuerySelector(inp.selector);
          if (el) return el;
        }
      }
    }
    return null;
  }

  // 根据选项元素向上查找题目容器（精确定位到单道题）
  function findQuestionContainer(element) {
    if (!element) return null;

    // 优先使用腾讯问卷的精确容器选择器
    const tencentContainer = element.closest(
      "section.question[data-question-id]"
    );
    if (tencentContainer) {
      return tencentContainer;
    }

    // 先找到这个选项所属的所有同级选项（同一道题的选项）
    const elementInput =
      element.tagName === "INPUT" ? element : element.querySelector("input");
    const inputName = elementInput?.name;

    let current = element.parentElement;
    let bestContainer = null;
    let depth = 0;
    const maxDepth = 4; // 限制层数，只找最近的容器

    while (current && current !== document.body && depth < maxDepth) {
      // 检查当前容器内有多少组选项（通过不同的 name 判断）
      const allInputs = current.querySelectorAll(
        'input[type="radio"], input[type="checkbox"]'
      );
      const names = new Set();
      allInputs.forEach((inp) => {
        if (inp.name) names.add(inp.name);
      });

      // 如果这个容器只包含一道题的选项（1个name），就是我们要的
      if (names.size === 1 && allInputs.length >= 2) {
        bestContainer = current;
        // 继续向上找一层，看看父元素是否也只包含这一道题
        // 但不要找太多层
      } else if (names.size > 1) {
        // 包含多道题了，停止，使用上一个找到的容器
        break;
      }

      // 如果没有 input，检查是否有可点击的选项元素
      if (allInputs.length === 0) {
        const options = current.querySelectorAll(
          '.option, [class*="option"], [class*="choice"]'
        );
        if (options.length >= 2 && options.length <= 6) {
          bestContainer = current;
        }
      }

      current = current.parentElement;
      depth++;
    }

    // 如果没找到，返回选项的直接父元素的父元素
    return (
      bestContainer ||
      element.parentElement?.parentElement ||
      element.parentElement ||
      element
    );
  }

  // 标记题目为已完成
  function markAsCompleted(element) {
    if (!element) return;

    // 添加完成样式
    // 检查是否已有标记
    if (element.dataset.aiAnswerCompleted === "true") return;

    // 创建完成标记
    removeHighlight(element);
    element.dataset.aiAnswerCompleted = "true";
    element.style.outline = "2px solid #22c55e";
    element.style.outlineOffset = "2px";
  }

  // 直接应用答案（使用AI返回的选择器）
  async function applyAnswerDirectly(question) {
    // 拖动配对 / 上下连线题：DOM 结构与其它题型完全不同，先单独识别
    if (document.querySelector(".sortable-list-wrapper, #pc-sequence-view")) {
      return applySequenceAnswerDirectly(question);
    }
    // 标准化题型名（模板识别名 → 内部名）
    const qtype = normalizeQuestionType(question.type);
    switch (qtype) {
      case "single":
        return applySingleAnswerDirectly(question);
      case "multiple":
        return applyMultipleAnswerDirectly(question);
      case "fill":
      case "translation":
      case "rewrite_sentence":
      case "grammar_fill":
        return applyFillAnswerDirectly(question);
      case "banked_cloze":
        return applyBankedClozeAnswer(question);
      case "dropdown_select":
        return applyDropdownSelectAnswer(question);
    }
    // 没有对应处理器：明确返回 false，别当成功
    return false;
  }

  // 判断答案是否真的有内容：[] / [""] / "<p></p>" 都算空
  function hasUsableAnswer(raw) {
    if (raw == null) return false;
    const list = Array.isArray(raw) ? raw.flat(4) : [raw];
    return list.some((v) => {
      if (v == null) return false;
      const s = String(v)
        .replace(/<[^>]*>/g, "")
        .replace(/&nbsp;/gi, " ")
        .replace(/&amp;/gi, "&")
        .trim();
      return s.length > 0;
    });
  }

  // ===== 拖动配对 / 上下连线题（.sortable-list-wrapper） =====
  function readSequenceState() {
    const wrap = document.querySelector(".sortable-list-wrapper");
    if (!wrap) return null;
    const kids = Array.from(wrap.children);
    const words = kids.filter((n) => (n.className || "").includes("sortable-list-question-no"));
    const replies = kids.filter((n) =>
      (n.className || "").includes("sequence-reply-view-item-text")
    );
    const letterOf = (n) => {
      const span = n.querySelector("span");
      const s = ((span && span.textContent) || "").trim();
      const m = s.match(/^([A-Za-z])\s*[.．、]/);
      return m ? m[1].toUpperCase() : "";
    };
    return { wrap, words, replies, letters: replies.map(letterOf) };
  }

  function targetLettersOf(raw) {
    const list = Array.isArray(raw) ? raw.flat(4) : [raw];
    return list
      .map((v) => String(v == null ? "" : v).trim().toUpperCase())
      .filter((v) => /^[A-Z]$/.test(v));
  }

  // 策略 1：点开一行，看是否弹出选项菜单
  async function sequenceTryClickMenu(targets) {
    const want = targets.join("");
    for (let i = 0; i < targets.length; i++) {
      const st = readSequenceState();
      if (!st) return false;
      if (st.letters[i] === targets[i]) continue;
      dispatchMouseSequence(st.replies[i]);
      await sleep(350);
      const roots = Array.from(
        document.querySelectorAll(
          ".ant-dropdown:not(.ant-dropdown-hidden), .ant-select-dropdown:not(.ant-select-dropdown-hidden)"
        )
      );
      let picked = false;
      for (const root of roots) {
        const items = Array.from(
          root.querySelectorAll("li, .ant-select-item, .ant-dropdown-menu-item")
        );
        const hit = items.find((it) => {
          const s = (it.textContent || "").trim();
          const m = s.match(/^([A-Za-z])\s*[.．、]/);
          return m && m[1].toUpperCase() === targets[i];
        });
        if (hit) {
          hit.click();
          picked = true;
          await sleep(250);
          break;
        }
      }
      if (!picked) {
        document.body.click();
        await sleep(120);
      }
    }
    const after = readSequenceState();
    if (after && after.letters.join("") === want) {
      sendLog("success", "配对题：通过选项菜单完成");
      return true;
    }
    return false;
  }

  // 策略 2：鼠标拖拽（mousedown → mousemove → mouseup）
  async function sequenceTryDrag(targets) {
    const want = targets.join("");
    for (let i = 0; i < targets.length; i++) {
      const st = readSequenceState();
      if (!st) return false;
      if (st.letters[i] === targets[i]) continue;
      const srcIdx = st.letters.indexOf(targets[i]);
      if (srcIdx < 0) return false;
      const src = st.replies[srcIdx];
      const dst = st.replies[i];
      const a = src.getBoundingClientRect();
      const b = dst.getBoundingClientRect();
      const ax = a.left + 10;
      const ay = a.top + a.height / 2;
      const bx = b.left + 10;
      const by = b.top + b.height / 2;
      src.dispatchEvent(
        new MouseEvent("mousedown", { bubbles: true, clientX: ax, clientY: ay })
      );
      await sleep(120);
      for (let k = 1; k <= 8; k++) {
        document.dispatchEvent(
          new MouseEvent("mousemove", {
            bubbles: true,
            clientX: ax + ((bx - ax) * k) / 8,
            clientY: ay + ((by - ay) * k) / 8,
          })
        );
        await sleep(40);
      }
      document.dispatchEvent(
        new MouseEvent("mouseup", { bubbles: true, clientX: bx, clientY: by })
      );
      await sleep(250);
    }
    const after = readSequenceState();
    if (after && after.letters.join("") === want) {
      sendLog("success", "配对题：通过拖拽完成");
      return true;
    }
    return false;
  }

  // 策略 3：直接重排 DOM（平台只按节点顺序取答案时有效）
  async function sequenceTryReorder(targets) {
    const want = targets.join("");
    for (let round = 0; round < 3; round++) {
      const st = readSequenceState();
      if (!st) return false;
      if (st.letters.join("") === want) return true;
      for (let i = 0; i < st.replies.length; i++) {
        if (st.letters[i] === targets[i]) continue;
        let j = -1;
        for (let k = i + 1; k < st.letters.length; k++) {
          if (st.letters[k] === targets[i]) { j = k; break; }
        }
        if (j < 0) break;
        const a = st.replies[i];
        const b = st.replies[j];
        const mark = document.createComment("swap");
        a.parentNode.insertBefore(mark, a);
        b.parentNode.insertBefore(a, b);
        mark.parentNode.insertBefore(b, mark);
        mark.remove();
        await sleep(120);
      }
      await sleep(300);
      const after = readSequenceState();
      if (after && after.letters.join("") === want) {
        sendLog("success", "配对题：已按答案重排节点");
        return true;
      }
    }
    return false;
  }

  async function applySequenceAnswerDirectly(question) {
    const st = readSequenceState();
    if (!st || st.replies.length === 0) return false;
    const targets = targetLettersOf(question.answer);
    if (targets.length !== st.replies.length) {
      sendLog(
        "warning",
        `配对题：答案 ${targets.length} 个，页面 ${st.replies.length} 个，数量对不上`
      );
      return false;
    }
    const want = targets.join("");
    if (st.letters.join("") === want) {
      sendLog("info", "配对题：当前顺序已经正确");
      return true;
    }
    sendLog("info", `配对题：目标 ${want}，当前 ${st.letters.join("")}`);
    if (await sequenceTryClickMenu(targets)) return true;
    if (await sequenceTryDrag(targets)) return true;
    if (await sequenceTryReorder(targets)) return true;
    sendLog("warning", "配对题：三种方式都没生效，跳过提交");
    return false;
  }
  // 题型名标准化
  function normalizeQuestionType(type) {
    const map = {
      single_choice: "single",
      blank_choice: "single",
      multiple_choice: "multiple",
      choice: "single",
      fill_blank: "fill",
      blank_filling: "fill",
      blank: "fill",
    };
    return map[type] || type;
  }

  // 单选题 - 直接点击对应选项
  async function applySingleAnswerDirectly(question) {
    const answerRaw = String(question.answer).trim();
    const answerUpper = answerRaw.toUpperCase();

    // 尝试按字母匹配
    for (const option of question.options) {
      if (option.label.toUpperCase() === answerUpper) {
        await clickOptionElement(option);
        return;
      }
    }

    // 回退：按数字索引匹配
    const idx = parseInt(answerRaw);
    if (!isNaN(idx) && idx >= 0 && idx < question.options.length) {
      await clickOptionElement(question.options[idx]);
      return;
    }

    // 回退：按选项文本匹配（答案返文本而不是字母时；单字母不参与，避免误命中）
    if (!/^[A-Za-z]$/.test(answerRaw)) {
      const wantTxt = answerRaw.replace(/\s+/g, " ").trim().toLowerCase();
      const byText = (question.options || []).find((o) => {
        const t = String(o.text || "").replace(/\s+/g, " ").trim().toLowerCase();
        return t && (t === wantTxt || t.includes(wantTxt) || wantTxt.includes(t));
      });
      if (byText) {
        await clickOptionElement(byText);
      }
    }
  }

  async function clickOptionElement(option) {
    let element = option.element;
    if (!element && option.selector) {
      element = safeQuerySelector(option.selector);
    }
    if (!element) {
      console.warn(`[AI答题助手] 找不到选项元素: ${option.label}, selector: ${option.selector}`);
      return false;
    }
    const ok = await clickChoiceOption(element);
    console.log(
      ok
        ? `[AI答题助手] 选项已选中: ${option.label}`
        : `[AI答题助手] 选项点击后未选中: ${option.label}`
    );
    return ok;
  }

  // 选项是否处于选中态（U校园 .option 用类名标记，不写 aria）
  function isOptionSelected(el) {
    if (!el) return false;
    for (let cur = el; cur && cur !== document.body; cur = cur.parentElement) {
      const cls = typeof cur.className === "string" ? cur.className : "";
      if (/(^|[\s_-])(selected|checked|active|chosen|isSelected|isChecked)([\s_-]|$)/i.test(cls)) {
        return true;
      }
      const aria = cur.getAttribute && cur.getAttribute("aria-checked");
      if (aria === "true") return true;
      const input = cur.querySelector && cur.querySelector("input[type='radio'], input[type='checkbox']");
      if (input && input.checked) return true;
    }
    return false;
  }

  // 点击一个选项：只发一次点击序列，并在点后校验选中态。
  // 站点对 .option 是"切换"语义，重复点击会把刚选中的又取消，
  // 所以这里绝不重复点，且点击前先判断是否已选中。
  async function clickChoiceOption(el) {
    if (!el) return false;
    if (isOptionSelected(el)) return true;

    const radio =
      el.tagName === "INPUT"
        ? el
        : el.querySelector && el.querySelector("input[type='radio'], input[type='checkbox']");
    if (radio) {
      radio.click();
      await sleep(120);
      if (isOptionSelected(el)) return true;
    }

    // 单次点击序列（顺序正确：pointer → mouse → click）
    const fire = (target) => {
      ["pointerdown", "mousedown", "pointerup", "mouseup", "click"].forEach((type) => {
        target.dispatchEvent(
          new MouseEvent(type, {
            bubbles: true,
            cancelable: true,
            view: window,
            button: 0,
          })
        );
      });
    };

    fire(el);
    await sleep(200);
    if (isOptionSelected(el)) return true;

    // 兜底：点内层文本/字母节点
    const inner =
      el.querySelector(".content") || el.querySelector(".caption") || el.querySelector("p");
    if (inner) {
      fire(inner);
      await sleep(200);
      if (isOptionSelected(el)) return true;
    }

    // 最后一招：原生 click
    if (typeof el.click === "function") {
      el.click();
      await sleep(200);
      if (isOptionSelected(el)) return true;
    }

    return false;
  }

  // 多选题 - 点击所有正确选项
  async function applyMultipleAnswerDirectly(question) {
    // 统一成字母/文本数组：兼容 "ABEF"、["A","B"]、[["A","B","E","F"]]
    let answers = splitChoiceLetters(question.answer);
    console.log(`[AI答题助手] 多选答案:`, answers);

    let ok = 0;
    const norm = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();
    // 只有长度 > 1 的答案才参与文本匹配，否则单字母 "a" 会命中所有含 a 的选项
    const answerTexts = answers.map(norm).filter((a) => a.length > 1);

    for (const option of question.options) {
      const labelHit = answers.includes(String(option.label).toUpperCase());
      const optText = norm(option.text);
      const textHit =
        answerTexts.length > 0 &&
        optText &&
        answerTexts.some(
          (a) => a === optText || optText.includes(a) || a.includes(optText)
        );

      if (!labelHit && !textHit) continue;

      let element = option.element;
      if (!element && option.selector) {
        element = safeQuerySelector(option.selector);
      }

      if (!element) {
        console.warn(
          `[AI答题助手] 找不到选项元素: ${option.label}, selector: ${option.selector}`
        );
        continue;
      }

      if (await clickChoiceOption(element)) {
        ok++;
        console.log(`[AI答题助手] 多选已选中: ${option.label}`);
      } else {
        console.warn(`[AI答题助手] 多选点击后未选中: ${option.label}`);
      }
      await sleep(200);
    }
    console.log(`[AI答题助手] 多选完成 ${ok}/${answers.length}`);
  }

  // 填空题 - 填写答案（每个空填对应的答案）
  async function applyFillAnswerDirectly(question) {
    let answers = question.answer;

    // 确保answers是数组
    if (!Array.isArray(answers)) {
      answers = [answers];
    }

    // 解析输入框列表
    const inputElements = [];
    for (const inputInfo of question.inputs) {
      let element = inputInfo.element;
      if (!element && inputInfo.selector) {
        element = safeQuerySelector(inputInfo.selector);
      }
      if (element) {
        inputElements.push(element);
      }
    }

    if (inputElements.length === 0 && question.inputs?.length > 0) {
    }

    if (inputElements.length === 0) {
      console.warn(`[AI答题助手] 找不到填空题输入框`);
      return;
    }

    // 每个空填对应答案（并列答案取第一个候选）
    for (let i = 0; i < inputElements.length; i++) {
      const raw = i < answers.length ? answers[i] : "";
      const val = pickFillVariant(raw);
      if (val !== String(raw).trim()) {
        console.log(
          `[AI答题助手] 第 ${i + 1} 空并列答案取第一项: ${JSON.stringify(raw)} -> "${val}"`
        );
      }
      await fillInput(inputElements[i], val);
      await sleep(100);
    }
    console.log(`[AI答题助手] 填空已填写: ${answers.join(', ')}`);
  }
  // 同一空位的多个可接受答案，平台用的是数组：["ask for help","seek help"]。
  // 只认这种结构：数组取第一个非空项。
  // 不按逗号/斜杠切分字符串 —— 英文句子里的逗号同样会被误当成并列，
  // 之前那种启发式判断在中英文整句上都会切错。
  function pickFillVariant(raw) {
    if (raw == null) return "";

    if (Array.isArray(raw)) {
      const first = raw.find((x) => x != null && String(x).trim() !== "");
      return first == null ? "" : stripHtmlText(first);
    }

    return stripHtmlText(raw);
  }

  // 答案里可能带 <p>/<br> 等标记，直接写进输入框会出现字面标签
  function stripHtmlText(raw) {
    return String(raw == null ? "" : raw)
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<\/?[a-zA-Z][^>]*>/g, "")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/\s+/g, " ")
      .trim();
  }

  // 下拉选择题（段落匹配等）：点开 trigger → 从弹出的菜单里按序选
  // 关键约束：
  //   1) antd trigger 是"点击切换"，只能发一次原生 click，合成序列会开了又关
  //   2) 菜单可能向上或向下弹，会盖住相邻空位 —— 每步先等上一个菜单真正消失
  //   3) 点 trigger 前用 elementFromPoint 校验坐标没有遮挡，否则滚动重试
  async function applyDropdownSelectAnswer(question) {
    let answers = question.answer;
    if (!Array.isArray(answers)) answers = [answers];
    answers = answers.map((a) => String(a == null ? "" : a).trim());

    const triggers = (question.inputs || [])
      .map((inp) => inp.element || (inp.selector ? safeQuerySelector(inp.selector) : null))
      .filter(Boolean);

    if (triggers.length === 0) {
      sendLog("warning", "找不到下拉选择触发器（模板 dropdown_select 未匹配）");
      return;
    }

    let filled = 0;
    const total = Math.min(triggers.length, answers.length);
    sendLog("info", `下拉题：${triggers.length} 个空 / ${answers.length} 个答案`);

    for (let i = 0; i < total; i++) {
      const answer = answers[i];
      if (!answer) continue;
      const trigger = triggers[i];

      const optionTexts = getDropdownOptionTexts(trigger);
      const wantText = pickOptionText(answer, optionTexts);
      if (!wantText) {
        sendLog(
          "warning",
          `第 ${i + 1} 空答案 ${answer} 无法映射到选项（候选 ${optionTexts.length} 个）`
        );
        continue;
      }

      const beforeText = readAnswerText(trigger);
      // 已经是目标值 → 跳过；否则一律重设（修掉上一轮可能写错的值）
      if (beforeText === wantText) {
        filled++;
        sendLog("success", `第 ${i + 1} 空已是「${beforeText}」，跳过`);
        continue;
      }
      sendLog("info", `第 ${i + 1} 空：当前「${beforeText}」→ 选「${wantText}」`);

      let ok = false;
      for (let attempt = 0; attempt < 2 && !ok; attempt++) {
        await closeAnyDropdown(true);
        await sleep(120);

        // 滚动到可点位置，并校验没有被残留菜单遮挡
        const clickable = await ensureTriggerClickable(trigger);
        if (!clickable) {
          sendLog("warning", `第 ${i + 1} 空被遮挡，无法点击`);
          break;
        }

        trigger.click();

        const hit = await waitForMenuOption(wantText, optionTexts, 1600, trigger);
        if (!hit) {
          if (attempt === 0) {
            await closeAnyDropdown(true);
            await sleep(100);
            dispatchMouseSequence(trigger);
            await sleep(200);
            const retryHit = await waitForMenuOption(wantText, optionTexts, 1200, trigger);
            if (retryHit) {
              await clickMenuOption(retryHit, trigger);
              ok = readAnswerText(trigger) === wantText;
            }
          }
          if (!ok) {
            sendLog("warning", `第 ${i + 1} 空未弹出含「${wantText}」的菜单`);
          }
          continue;
        }

        await clickMenuOption(hit, trigger);
        ok = (await confirmFilled(trigger)) || readAnswerText(trigger) === wantText;
        if (!ok && attempt === 0) {
          await closeAnyDropdown(true);
        }
      }

      const afterText = readAnswerText(trigger);
      if (ok && afterText === wantText) {
        filled++;
        sendLog("success", `第 ${i + 1} 空已选「${afterText}」`);
      } else {
        sendLog(
          "warning",
          `第 ${i + 1} 空未能填上（当前「${afterText}」，应选「${wantText}」）`
        );
      }

      await closeAnyDropdown(true);
      await sleep(100);
    }

    sendLog("info", `下拉选择完成 ${filled}/${total}`);
  }

  function getAnswerTextNode(trigger) {
    return trigger.querySelector(".user-answer-text") || trigger;
  }

  // 读该空当前显示的选择值（空则返回「点击选择」）
  function readAnswerText(trigger) {
    const node = getAnswerTextNode(trigger);
    const t = String(node.textContent || "").replace(/\s+/g, " ").trim();
    if (!t || t.includes("点击选择")) return "点击选择";
    return t;
  }

  // 下拉占位判断。
  // 站点的可靠状态在 .user-answer 上：空 → class 含 empty，已选 → 含 selected。
  // 只看文本会被整段菜单文本骗到（菜单也在这个 span 里），所以类名优先。
  function isDropdownEmpty(textNode) {
    if (!textNode) return true;

    const norm = (s) => String(s || "").replace(/\s+/g, " ").trim();
    const t = norm(textNode.textContent);

    // 先看类名
    const ua =
      (textNode.classList && textNode.classList.contains("user-answer")
        ? textNode
        : textNode.closest && textNode.closest(".user-answer")) || null;
    if (ua) {
      if (ua.classList.contains("selected")) return false;
      if (ua.classList.contains("empty")) return true;
    }

    // 退化到文本
    if (t === "" || t.includes("点击选择")) return true;
    return false;
  }

  async function confirmFilled(trigger) {
    for (let k = 0; k < 6; k++) {
      if (!isDropdownEmpty(getAnswerTextNode(trigger))) return true;
      await sleep(100);
    }
    return false;
  }

  // 从 scoop-select-wrapper 的隐藏测量层读出全部选项文本（顺序即 A,B,C...）
  function getDropdownOptionTexts(trigger) {
    const wrapper =
      trigger.closest(".scoop-select-wrapper") || trigger.closest(".fe-scoop");
    if (!wrapper) return [];
    const texts = [];
    wrapper.querySelectorAll("i, p").forEach((el) => {
      if (el.children.length > 1) return;
      const t = String(el.textContent || "").replace(/\s+/g, " ").trim();
      if (!t || t.length > 80) return;
      if (!texts.includes(t)) texts.push(t);
    });
    return texts;
  }

  // 字母答案 → 选项文本（A→第1项，H→第8项）
  function pickOptionText(answer, optionTexts) {
    if (!optionTexts.length) return null;
    if (/^[A-Z]$/i.test(answer)) {
      const idx = answer.toUpperCase().charCodeAt(0) - 65;
      if (idx >= 0 && idx < optionTexts.length) return optionTexts[idx];
      return null;
    }
    const norm = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();
    const want = norm(answer);
    return (
      optionTexts.find((t) => norm(t) === want) ||
      optionTexts.find((t) => norm(t).includes(want)) ||
      null
    );
  }

  function isElementVisible(el) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const st = getComputedStyle(el);
    if (st.visibility === "hidden" || st.display === "none") return false;
    if (Number(st.opacity || 1) < 0.1) return false;
    return true;
  }

  // 找当前可见的菜单根（antd portal 挂在 body 末尾）
  function getOpenDropdownRoots() {
    const roots = [];
    document
      .querySelectorAll(
        ".ant-dropdown, .ant-select-dropdown, [class*='dropdown-menu'], [class*='select-dropdown']"
      )
      .forEach((el) => {
        if (el.classList.contains("ant-dropdown-hidden")) return;
        if (el.classList.contains("ant-select-dropdown-hidden")) return;
        if (!isElementVisible(el)) return;
        roots.push(el);
      });
    return roots;
  }

  // 取某个空位自己的菜单项。
  // 这个站点的下拉不是 body portal：每个空的 .ant-dropdown 就嵌在它自己的
  // .scoop-select-wrapper 里，未展开时带 ant-dropdown-hidden。
  // 按 wrapper 隔离可以彻底避免"点到别的空的菜单"。
  function getBlankMenuItems(trigger) {
    const wrapper =
      trigger.closest(".scoop-select-wrapper") || trigger.closest(".fe-scoop");
    if (!wrapper) return { items: [], menu: null, open: false };

    const menus = Array.from(wrapper.querySelectorAll(".ant-dropdown"));
    const openMenu = menus.find(
      (m) =>
        !m.classList.contains("ant-dropdown-hidden") &&
        !m.classList.contains("ant-select-dropdown-hidden")
    );
    const menu = openMenu || menus[0] || wrapper.querySelector(".ant-dropdown-menu") || wrapper;

    let items = Array.from(
      menu.querySelectorAll(".ant-dropdown-menu-item, [role='menuitem']")
    );
    if (!items.length) items = Array.from(menu.querySelectorAll("li"));
    if (!items.length) items = Array.from(menu.querySelectorAll(".select-option"));

    return { items, menu, open: Boolean(openMenu) };
  }

  // 按答案取菜单项：优先 data-menu-id 末字母（...-A ~ ...-H），再按索引，最后按文本
  function pickMenuItem(items, answer, optionTexts) {
    const norm = (s) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();
    if (!items.length) return null;

    if (/^[A-Z]$/i.test(answer)) {
      const L = answer.toUpperCase();
      const byId = items.find((el) => {
        const id = el.getAttribute("data-menu-id") || "";
        return id.endsWith("-" + L) || id.endsWith(L);
      });
      if (byId) return byId;
      const idx = L.charCodeAt(0) - 65;
      if (idx >= 0 && idx < items.length) return items[idx];
      return null;
    }

    const want = norm(answer);
    return (
      items.find((el) => norm(el.textContent) === want) ||
      items.find((el) => norm(el.textContent).includes(want)) ||
      null
    );
  }

  // 轮询等该空的菜单展开并取出目标项
  async function waitForMenuOption(wantText, optionTexts, timeoutMs, trigger) {
    const deadline = Date.now() + timeoutMs;
    let last = null;

    while (Date.now() < deadline) {
      const { items, open } = getBlankMenuItems(trigger);
      if (items.length) {
        const hit = pickMenuItem(items, wantText, optionTexts);
        if (hit) {
          last = hit;
          // 菜单已展开就直接返回；未展开再多等一会（antd 展开是同步 class 变化）
          if (open) return hit;
        }
      }
      await sleep(100);
    }
    // 超时：若已经定位到项但菜单没展开，返回它让上层尝试点击
    return last;
  }

  // 兜底：在该空位 wrapper 内找可见的、文本等于目标的节点
  function findVisibleOptionGlobal(want, trigger) {
    const norm = (s) => String(s || "").replace(/\s+/g, " ").trim();
    const wrapper =
      (trigger && (trigger.closest(".scoop-select-wrapper") || trigger.closest(".fe-scoop"))) ||
      document;
    const candidates = [];

    wrapper.querySelectorAll("li, div, span, p, i, a").forEach((el) => {
      if (el.children.length > 1) return;
      if (norm(el.textContent) !== want) return;
      if (!isElementVisible(el)) return;
      if (
        el.closest(
          "[style*='visibility: hidden'], [style*='visibility:hidden'], [style*='visibility: collapse']"
        )
      ) {
        return;
      }
      // 不能是 trigger 自身显示出来的答案文本
      if (trigger && trigger.contains(el)) return;
      candidates.push(el);
    });

    if (!candidates.length) return null;
    if (candidates.length === 1) return candidates[0];

    // 多个候选：取离 trigger 最近的那一个（菜单总是贴着 trigger 弹出）
    if (trigger) {
      const tr = trigger.getBoundingClientRect();
      const tcx = tr.left + tr.width / 2;
      const tcy = tr.top + tr.height / 2;
      candidates.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        const da = Math.abs(ra.left + ra.width / 2 - tcx) + Math.abs(ra.top + ra.height / 2 - tcy);
        const db = Math.abs(rb.left + rb.width / 2 - tcx) + Math.abs(rb.top + rb.height / 2 - tcy);
        return da - db;
      });
    }
    return candidates[0];
  }

  async function clickMenuOption(el, trigger) {
    try {
      el.scrollIntoView({ block: "nearest" });
    } catch (_) {}
    await sleep(60);
    el.click();
    await sleep(300);

    // 点完没变化：rc-menu 可能监听 mousedown，补一次完整序列
    if (trigger && isDropdownEmpty(getAnswerTextNode(trigger))) {
      dispatchMouseSequence(el);
      await sleep(260);
    }
  }

  // 点 trigger 前确保坐标处没有别的东西挡住（向上弹的菜单会盖住上面的空）
  async function ensureTriggerClickable(trigger) {
    for (let k = 0; k < 4; k++) {
      try {
        trigger.scrollIntoView({ block: "center", inline: "nearest" });
      } catch (_) {}
      await sleep(150);

      const r = trigger.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) {
        await sleep(150);
        continue;
      }
      // 靠近视口边缘时留出余量，避免菜单贴边向上弹
      const vh = window.innerHeight;
      if (r.top < 80) window.scrollBy(0, -160);
      if (r.bottom > vh - 80) window.scrollBy(0, 160);
      await sleep(120);

      const r2 = trigger.getBoundingClientRect();
      const cx = Math.min(Math.max(r2.left + r2.width / 2, 1), window.innerWidth - 1);
      const cy = Math.min(Math.max(r2.top + r2.height / 2, 1), window.innerHeight - 1);
      const top = document.elementFromPoint(cx, cy);

      if (!top) {
        await sleep(120);
        continue;
      }
      if (top === trigger || trigger.contains(top) || top.contains(trigger)) {
        return true;
      }
      // 被遮挡：先收起残留菜单再试
      await closeAnyDropdown(true);
      await sleep(150);
    }

    // 最后一轮：不再校验，直接允许点击（避免死循环）
    const r3 = trigger.getBoundingClientRect();
    return r3.width > 0 && r3.height > 0;
  }

  function dispatchMouseSequence(el) {
    ["mousedown", "mouseup", "click"].forEach((type) => {
      el.dispatchEvent(
        new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          view: window,
          button: 0,
        })
      );
    });
  }

  // 收起残留菜单：Esc + 点文档空白，并轮询等它真的不可见
  async function closeAnyDropdown(waitGone) {
    if (!getOpenDropdownRoots().length) return;

    for (let k = 0; k < 3; k++) {
      try {
        document.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Escape",
            code: "Escape",
            keyCode: 27,
            which: 27,
            bubbles: true,
          })
        );
      } catch (_) {}
      await sleep(120);

      if (!getOpenDropdownRoots().length) return;

      // Esc 不管用就点页面空白处
      try {
        document.body.dispatchEvent(
          new MouseEvent("mousedown", {
            bubbles: true,
            cancelable: true,
            view: window,
          })
        );
        document.body.click();
      } catch (_) {}
      await sleep(120);

      if (!getOpenDropdownRoots().length) return;
    }

    if (!waitGone) return;
    // 还在：最多再等 600ms
    const deadline = Date.now() + 600;
    while (Date.now() < deadline) {
      if (!getOpenDropdownRoots().length) return;
      await sleep(100);
    }
  }

  // 选词填空题 - 点击选项词 → 点击对应的空，再直接填入 value
  async function applyBankedClozeAnswer(question) {
    let answers = question.answer;
    if (!Array.isArray(answers)) { answers = [answers]; }

    // 使用 question 已解析的 inputs（空位）
    const blanks = question.inputs
      .map(inp => inp.element || (inp.selector ? safeQuerySelector(inp.selector) : null))
      .filter(Boolean);

    for (let i = 0; i < Math.min(answers.length, blanks.length); i++) {
      // 答案可能是数组（同一空位多个可接受词），取第一个，不能用 String() 拼成逗号串
      const word = pickFillVariant(answers[i]);
      const blank = blanks[i];

      // 步骤1: 点击对应的候选词
      const allOptionEls = document.querySelectorAll('.option, [class*="option"]');
      for (const opt of allOptionEls) {
        if (opt.textContent.trim() === word) {
          opt.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
          opt.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
          opt.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
          await sleep(200);
          break;
        }
      }

      // 步骤2: 点击对应的空位（触发 SPA 状态）
      blank.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      blank.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
      blank.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      await sleep(150);
      blank.dispatchEvent(new Event('input', { bubbles: true }));
      blank.dispatchEvent(new Event('change', { bubbles: true }));

      // 步骤3: 直接用 fillInput 填入 value（兼容 React 受控组件）
      await fillInput(blank, word);
      await sleep(100);
    }
    console.log('[AI答题助手] 选词填空已填入: ' + answers.join(', '));
  }

  // 填写输入框（兼容 React/Vue 受控组件）
  async function fillInput(element, value) {
    // 聚焦
    element.focus();
    await sleep(50);

    // React 受控组件：通过原生 setter 触发框架响应
    const nativeSetter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype, 'value'
    ).set;
    const nativeTextAreaSetter = Object.getOwnPropertyDescriptor(
      window.HTMLTextAreaElement.prototype, 'value'
    ).set;
    const setter = element.tagName === 'TEXTAREA' ? nativeTextAreaSetter : nativeSetter;

    // 清空
    setter.call(element, '');
    element.dispatchEvent(new Event('input', { bubbles: true }));
    await sleep(30);

    // 写入新值
    setter.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));

    // 模拟键盘输入
    element.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true }));
    element.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));

    element.blur();
  }

  // ===== 可编辑提示词 =====
  const PROMPT_KEY = "promptSettings";
  const PROMPT_DEFAULTS = {
    // 评论题：{material} 会被替换成题目素材
    comment: [
      "你在替一名大学生回复课堂讨论区。要求：",
      "1. 用与讨论题目相同的语言回答；题目是中文就用中文，是英文就用英文",
      "2. 2 到 3 句，40 到 70 词，口语一点，像学生随手写的，不要写成作文",
      "3. 不要用破折号、分号、括号堆砌；不要 markdown、不要 emoji、不要编号",
      "4. 不要用 In conclusion / Moreover / Furthermore / delve 这类书面套话",
      "5. 不要提到 AI、不要说自己是被生成的",
      "6. 只输出正文，不要任何解释或标题",
      "",
      "讨论题目：",
      "{material}",
    ].join("\n"),
    // 附加到每道题提示词末尾，用来指定语言或格式偏好
    answerExtra: "答案语言与题目保持一致：中文题目用中文作答，英文题目用英文作答。",
  };
  let promptSettings = { ...PROMPT_DEFAULTS };

  async function loadPromptSettings() {
    try {
      const r = await chrome.storage.local.get([PROMPT_KEY]);
      const s = r[PROMPT_KEY] || {};
      promptSettings = {
        comment: typeof s.comment === "string" && s.comment.trim() ? s.comment : PROMPT_DEFAULTS.comment,
        answerExtra:
          typeof s.answerExtra === "string" ? s.answerExtra : PROMPT_DEFAULTS.answerExtra,
      };
    } catch (_) {
      promptSettings = { ...PROMPT_DEFAULTS };
    }
  }
  loadPromptSettings();
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes[PROMPT_KEY]) loadPromptSettings();
    });
  } catch (_) {}
  const AUTO_SETTINGS_KEY = "autoNextSettings";
  const AUTO_DEFAULTS = {
    enabled: false,
    submitWait: 1,      // 点提交前等多久
    postSubmitWait: 10, // 提交后等多久再切题（部分题目有提交延迟）
    readingWait: 30,    // 阅读题挂机时长
    materialWait: 15,   // 材料题（纯正文页）停留时长
    videoTailWait: 3,   // 视频播完后等待
    commentWait: 8,     // 评论发布后等待
  };

  async function loadAutoSettings() {
    try {
      const r = await chrome.storage.local.get([AUTO_SETTINGS_KEY]);
      const s = r[AUTO_SETTINGS_KEY] || {};
      const num = (v, d) => {
        const n = Number(v);
        return Number.isFinite(n) && n >= 0 ? n : d;
      };
      return {
        enabled: Boolean(s.enabled),
        submitWait: num(s.submitWait, AUTO_DEFAULTS.submitWait),
        postSubmitWait: num(s.postSubmitWait, AUTO_DEFAULTS.postSubmitWait),
        readingWait: num(s.readingWait, AUTO_DEFAULTS.readingWait),
        materialWait: num(s.materialWait, AUTO_DEFAULTS.materialWait),
        videoTailWait: num(s.videoTailWait, AUTO_DEFAULTS.videoTailWait),
        commentWait: num(s.commentWait, AUTO_DEFAULTS.commentWait),
      };
    } catch (_) {
      return { ...AUTO_DEFAULTS };
    }
  }

  // 页面属于哪一类
  function detectPageKind() {
    // 视频页要先分清是不是「视频 + 填空/选择」的混合题
    if (document.querySelector(".question-video-player video, video.vjs-tech")) {
      const scope = document.querySelector("#main-content") || document.body;
      const hasInputs = scope.querySelectorAll(
        "input[type='text'], input:not([type]), textarea, .question-inputbox-input"
      ).length > 0;
      const hasChoices =
        scope.querySelectorAll(".option, .select-option, .scoop-input-wrapper").length > 0;
      return hasInputs || hasChoices ? "video_question" : "video";
    }
    if (document.querySelector(".p-oral-personal-state")) return "oral";
    // 评论／讨论题：输入框可能就在本页，也可能在 bbs.unipus.cn 的 iframe 里
    if (document.querySelector(".ds-discussion-bottom-textArea textarea")) return "comment";
    if (
      document.querySelector(
        ".discussion-title, [class*='discussion'], iframe[src*='bbs.unipus.cn'], iframe[id*='discuss']"
      )
    ) {
      return "comment";
    }
    if (document.querySelector(".question-vocabulary, .vocActions")) return "vocabulary";
    if (document.querySelector(".question-rich-text-read, .richText")) return "reading";

    // 纯材料页（只有正文，没有输入框、没有可选项、也没有提交按钮）：
    // 教材里「Vocabulary learning strategies」「Unit project / Overview」这类页面
    // 就是一段 text-material，停留够时间平台才记录，不需要作答。
    const main = document.querySelector("#main-content") || document.body;
    const controls = main.querySelectorAll(
      "input[type='text'], input:not([type]), textarea, " +
      "[contenteditable='true'], .question-inputbox-input"
    );
    const hasChoices = main.querySelectorAll(".option, .select-option").length > 0;
    const hasSubmit = !!document.querySelector(
      ".question-common-course-page .btn, footer .btn"
    );
    if (!controls.length && !hasChoices && !hasSubmit) return "material";

    return "question";
  }

  // 统一的确认弹窗处理：antd modal / layui / iKnow 都点一遍
  async function confirmAnyDialog(timeoutMs = 3000) {
    const deadline = Date.now() + timeoutMs;
    const selectors = [
      ".ant-modal-footer .ant-btn-primary",
      ".ant-modal .ant-btn-primary",
      ".ant-btn-primary",
      ".layui-layer-btn0",
      ".iKnow",
      "[class*='dialog'] .btn",
      "[class*='dialog'] [class*='btn']",
    ];
    while (Date.now() < deadline) {
      for (const sel of selectors) {
        const btns = Array.from(document.querySelectorAll(sel)).filter(isElementVisible);
        const hit = btns.find((b) =>
          /确定|确 定|我知道|提交|继续|好的|OK/i.test(b.textContent || "")
        );
        if (hit) {
          hit.click();
          await sleep(400);
          return true;
        }
      }
      await sleep(200);
    }
    return false;
  }

  // 页面上的提示条文字（提交被拒时平台会弹 ant-message）
  function readToastText() {
    const nodes = document.querySelectorAll(
      ".ant-message-notice-content, .ant-message, [class*='message-notice']"
    );
    const parts = [];
    nodes.forEach((n) => {
      const s = (n.textContent || "").trim();
      if (s) parts.push(s.slice(0, 80));
    });
    return parts.join(" | ");
  }

  // 按文字找可点的提交按钮（选择器匹配不到时的兜底）
  function findSubmitByText() {
    const keys = ["提 交", "提交", "确定提交", "继续提交"];
    const all = document.querySelectorAll("a, button, span, div");
    const hits = [];
    all.forEach((el) => {
      if (el.children.length > 2) return;
      const txt = (el.textContent || "").trim();
      if (!txt || txt.length > 8) return;
      if (!keys.includes(txt)) return;
      if (!isElementVisible(el)) return;
      hits.push(el);
    });
    return hits.length ? hits[hits.length - 1] : null;
  }

  async function clickSubmitButton() {
    const sels = [
      ".question-common-course-page .btn",
      ".question-common-course-page--with-tip .btn",
      "footer .question-common-course-page .btn",
      "footer .btn",
    ];
    let btn = null;
    for (const sel of sels) {
      const list = Array.from(document.querySelectorAll(sel)).filter(isElementVisible);
      if (list.length) {
        btn = list[list.length - 1];
        break;
      }
    }
    if (!btn) {
      btn = findSubmitByText();
      if (btn) sendLog("info", "提交按钮按文字匹配到");
    }
    if (!btn) {
      sendLog("warning", "未找到提交按钮");
      return false;
    }

    // 记录点击前后的画面指纹，用来判断提交是否真的生效
    const before = (document.body.textContent || "").length + "|" +
      document.querySelectorAll(".question-inputbox-input, input, textarea").length;

    try { btn.scrollIntoView({ block: "center" }); } catch (_) {}
    await sleep(200);
    // 三个事件都发一遍，有些站点只挂 mousedown
    try {
      btn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      btn.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      btn.click();
    } catch (e) {
      sendLog("warning", "点击提交出错：" + e.message);
    }
    await sleep(900);

    const confirmed = await confirmAnyDialog(3000);
    await sleep(1200);

    const toast = readToastText();
    const after = (document.body.textContent || "").length + "|" +
      document.querySelectorAll(".question-inputbox-input, input, textarea").length;
    const changed = before !== after;

    if (toast) {
      sendLog("warning", "提交后页面提示：" + toast);
    }
    if (!confirmed && !changed) {
      sendLog("warning", "提交后页面没有变化，可能被判为未作答/校验未通过");
    } else {
      sendLog("info", confirmed ? "已提交（并确认弹窗）" : "已点击提交，页面已变化");
    }
    return true;
  }
  // 顶部：小题（胶囊）优先，小题到最右再点大题（方块）
  function getSmallTasks() {
    return Array.from(document.querySelectorAll(".pc-header-tasks-row .pc-task"));
  }
  function getBigTabs() {
    return Array.from(document.querySelectorAll(".pc-tab-row .ant-col"));
  }

  // 点元素时优先点内部真正挂事件的节点，单纯 click 外层容器常常无效
  function clickEl(el) {
    if (!el) return false;
    const target =
      el.querySelector(".pc-tab-view-container") ||
      el.querySelector(".pc-menu-node-name") ||
      el;
    try {
      target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      target.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
      target.click();
    } catch (_) {
      return false;
    }
    return true;
  }

  function bigActiveIndex() {
    return getBigTabs().findIndex((el) =>
      /pc-header-tab-activity/.test(String(el.className || ""))
    );
  }

  function smallActiveIndex() {
    return getSmallTasks().findIndex((el) =>
      /pc-header-task-activity/.test(String(el.className || ""))
    );
  }

  async function goNextQuestion() {
    const smalls = getSmallTasks();
    const sIdx = smallActiveIndex();
    if (sIdx >= 0 && sIdx < smalls.length - 1) {
      clickEl(smalls[sIdx + 1]);
      await sleep(1200);
      await confirmAnyDialog(1500);
      sendLog("info", `切换到下一小题（${sIdx + 2}/${smalls.length}）`);
      return true;
    }

    const bigs = getBigTabs();
    const bIdx = bigActiveIndex();
    if (bIdx >= 0 && bIdx < bigs.length - 1) {
      const want = bIdx + 1;
      clickEl(bigs[want]);

      // 等大题真正激活；点外层容器常常无效，这里验证后再补一次
      let ok = false;
      for (let i = 0; i < 10; i++) {
        await sleep(250);
        if (bigActiveIndex() === want) {
          ok = true;
          break;
        }
      }
      if (!ok) {
        sendLog("warning", "大题点击未生效，改用内部节点重试");
        const inner = bigs[want].querySelector(".pc-tab-view-container");
        clickEl(inner || bigs[want]);
        for (let i = 0; i < 10; i++) {
          await sleep(250);
          if (bigActiveIndex() === want) {
            ok = true;
            break;
          }
        }
      }
      if (!ok) {
        sendLog("error", "无法切换大题，停止推进");
        return false;
      }

      await confirmAnyDialog(1500);
      // 小题列表会整块重建，等它稳定后再点第一个
      await sleep(700);
      const s2 = getSmallTasks();
      const target =
        s2.find((el) => !/pc-header-task-activity/.test(String(el.className || ""))) || s2[0];
      if (target) {
        clickEl(target);
        await sleep(1000);
      }
      sendLog("info", `切换到下一大题（${want + 1}/${bigs.length}）`);
      return true;
    }
    return false;
  }
  // 大题与小题都到最右：点侧边栏目录的下一个节点
  async function goNextSection() {
    const nodes = Array.from(document.querySelectorAll(".pc-slider-menu-micro"));
    const cur = nodes.findIndex(
      (n) =>
        /pc-menu-activity/.test(String(n.className || "")) ||
        Boolean(n.querySelector(".pc-menu-activity"))
    );
    if (cur < 0) {
      sendLog("warning", "未在目录中定位当前节点");
      return false;
    }
    const next = nodes[cur + 1];
    if (!next) {
      sendLog("info", "目录已到最后一节，停止");
      return false;
    }
    const target = next.querySelector(".pc-menu-node-name") || next;
    target.click();
    await sleep(1500);
    await confirmAnyDialog(1500);
    sendLog("info", `切换到下一节：${(target.textContent || "").trim()}`);
    return true;
  }

  // 提交 → 下一题 → 下一节
  // 返回 true 表示确实切换到了下一个题目/小节
  async function advanceAfterDone(settings, submitFirst) {
    if (submitFirst) {
      // 提交前：短等待，避免上一次输入还没落库
      if (settings.submitWait > 0) {
        sendLog("info", `${settings.submitWait} 秒后提交`);
        await waitAuto(settings.submitWait * 1000);
      }
      // 等待期间被停止，就不要提交了
      if (autoAbort || !autoLoopActive) return false;
      await clickSubmitButton();
      // 提交后：有的题目提交是异步的，等它落库再切题，否则会切到下一题后又被弹回来
      if (settings.postSubmitWait > 0) {
        sendLog("info", `提交后等待 ${settings.postSubmitWait} 秒再切换`);
        await waitAuto(settings.postSubmitWait * 1000);
      }
      await confirmAnyDialog(2000);
    }
    if (await goNextQuestion()) return true;
    if (await goNextSection()) return true;
    sendLog("info", "没有更多题目");
    return false;
  }

  // 视频题：跳到最后 1 秒播放完，再等 N 秒
  async function handleVideoPage(settings, opts = {}) {
    const v = document.querySelector("video");
    if (!v) {
      sendLog("warning", "视频题未找到 video 元素");
      return false;
    }
    sendLog("info", "视频题：跳到结尾播放");
    try {
      v.muted = true;
      if (Number.isFinite(v.duration) && v.duration > 2) {
        // 倒数第 2 秒开始播，让它自然走完
        v.currentTime = Math.max(0, v.duration - 2);
      }
      await v.play().catch(() => {});
      const t0 = Date.now();
      while (Date.now() - t0 < 25000) {
        if (autoAbort || !autoLoopActive) return false;
        const left = Number.isFinite(v.duration) ? v.duration - v.currentTime : 99;
        if (v.ended || left < 0.35) break;
        // 有些播放器 seek 后会自动暂停，这里继续推
        if (v.paused) await v.play().catch(() => {});
        await sleep(200);
      }
    } catch (e) {
      sendLog("warning", `视频播放失败: ${e.message}`);
    }
    if (!opts.skipTailWait && settings.videoTailWait > 0) {
      await waitAuto(settings.videoTailWait * 1000);
    }
    return true;
  }

  // 单词卡：一直点「下一个」，直到进度到最后一个，再点一次翻到完成页
  async function handleVocabularyPage(settings) {
    const nextBtn = () =>
      document.querySelector(".vocActions .action.next, .vocActions .next");

    // 注意：不能拿「已学完全部…个生词啦」判完成 —— 那句话常驻在 swiper 的
    // 最后一张 slide 里，DOM 一直有，判据会永远为真，于是原地反复点第一张。
    const readRatio = () => {
      const n = document.querySelector(".progress .ratio span:first-child");
      const t = document.querySelector(".progress .ratio span:last-child");
      const toInt = (el) => {
        const v = parseInt((el && el.textContent || "").replace(/\D/g, ""), 10);
        return Number.isFinite(v) ? v : null;
      };
      return { cur: toInt(n), total: toInt(t) };
    };

    let ratio = readRatio();
    const total = ratio.total || 0;
    sendLog("info", `单词卡：共 ${total || "?"} 个，开始逐个点「下一个」`);

    let stuck = 0;
    for (let i = 0; i < 400; i++) {
      if (autoAbort || !autoLoopActive) return false;
      const btn = nextBtn();
      if (!btn) break;
      if (/disabled/.test(String(btn.className || ""))) break;

      clickEl(btn);
      await sleep(700);

      const now = readRatio();
      if (total && now.cur != null && now.cur >= total) {
        // 已到最后一个，再点一次翻到「已学完全部」页，让平台记录完成
        await sleep(500);
        const last = nextBtn();
        if (last && !/disabled/.test(String(last.className || ""))) {
          clickEl(last);
          await sleep(1000);
        }
        sendLog("success", `单词卡：已学到最后一个（${now.cur}/${total}）`);
        return true;
      }

      if (now.cur != null && ratio.cur != null && now.cur === ratio.cur) {
        stuck++;
        if (stuck === 3) {
          // 进度不动，再补点一次
          const again = nextBtn();
          if (again) clickEl(again);
          await sleep(800);
        }
        if (stuck >= 8) {
          sendLog("warning", "单词卡：进度连续不变，停止点击");
          break;
        }
      } else {
        stuck = 0;
      }
      ratio = now;
    }
    sendLog("info", "单词卡：点击结束");
    return true;
  }
  // 评论题：填 textarea 并点「发布」
  // ===== 评论题 =====
  // 平台把讨论区放在 bbs.unipus.cn 的 iframe 里，父页拿不到里面的 textarea，
  // 所以父页只负责生成文字，填和发布交给 iframe 里的同款脚本（postMessage 通信）。

  function buildCommentPrompt(material) {
    const tpl = promptSettings.comment || PROMPT_DEFAULTS.comment;
    const body = String(material || "").slice(0, 800);
    if (tpl.includes("{material}")) return tpl.replace(/\{material\}/g, body);
    return tpl + "\n\n" + body;
  }

  // 清掉模型爱加的装饰，避免一眼看出不是人写的
  function cleanCommentText(raw) {
    let s = String(raw || "");
    s = s.replace(/```[\s\S]*?```/g, " ");
    s = s.replace(/^["'“”'']+|["'“”'']+$/g, "");
    s = s.replace(/\*\*|__|`/g, "");
    s = s.replace(/[—–]/g, ",");
    s = s.replace(/[“”]/g, '"').replace(/[‘’]/g, "'");
    s = s.replace(/^#+\s*/gm, "");
    s = s.replace(/^(Answer|Response|Reply)\s*[:：]\s*/i, "");
    s = s.replace(/\s+/g, " ").trim();
    return s;
  }

  function findCommentFrame() {
    const frames = Array.from(document.querySelectorAll("iframe"));
    return (
      frames.find((f) => /bbs\.unipus\.cn|discuss/i.test(f.src || "")) ||
      frames.find((f) => /bbs\.unipus\.cn|discuss/i.test(f.id || "")) ||
      null
    );
  }

  function hasLocalCommentBox() {
    return !!document.querySelector(
      ".ds-discussion-bottom-textArea textarea, textarea[placeholder*='评论'], textarea[placeholder*='回复']"
    );
  }

  // 父页 → iframe：把文字送进去，等它填完并发布
  function fillCommentInFrame(frame, text) {
    return new Promise((resolve) => {
      const win = frame.contentWindow;
      if (!win) return resolve(false);
      let settled = false;
      const onMsg = (e) => {
        const d = e.data;
        if (!d || d.__unipusComment !== "done") return;
        settled = true;
        window.removeEventListener("message", onMsg);
        resolve(Boolean(d.ok));
      };
      window.addEventListener("message", onMsg);
      try {
        win.postMessage({ __unipusComment: "fill", text }, "*");
      } catch (_) {
        window.removeEventListener("message", onMsg);
        return resolve(false);
      }
      setTimeout(() => {
        if (settled) return;
        window.removeEventListener("message", onMsg);
        resolve(false);
      }, 15000);
    });
  }

  // iframe 侧：收到文字后填入并点发布
  window.addEventListener("message", async (e) => {
    const d = e.data;
    if (!d || d.__unipusComment !== "fill") return;
    if (e.source === window) return; // 只处理来自父页的消息
    const ta = document.querySelector(
      ".ds-discussion-bottom-textArea textarea, textarea[placeholder*='评论'], textarea[placeholder*='回复'], textarea"
    );
    let ok = false;
    if (ta) {
      try {
        await fillInput(ta, String(d.text || "").trim());
        await sleep(400);
        const btns = Array.from(
          document.querySelectorAll(".student-btns-submit button, .btns-submit button, button")
        ).filter(isElementVisible);
        const pub = btns.find((b) => /发\s*布|发表|提交|回复/i.test(b.textContent || ""));
        if (pub) {
          pub.click();
          await sleep(800);
          await confirmAnyDialog(2000);
          ok = true;
        }
      } catch (_) {
        ok = false;
      }
    }
    try {
      e.source.postMessage({ __unipusComment: "done", ok }, "*");
    } catch (_) {}
  });

  async function publishLocalComment(ta) {
    await sleep(400);
    const btns = Array.from(
      document.querySelectorAll(".student-btns-submit button, .btns-submit button, button")
    ).filter(isElementVisible);
    const pub = btns.find((b) => /发\s*布|发表|提交|回复/i.test(b.textContent || ""));
    if (!pub) return false;
    pub.click();
    await sleep(800);
    await confirmAnyDialog(2000);
    return true;
  }

  async function handleCommentPage(settings) {
    const localBox = hasLocalCommentBox()
      ? document.querySelector(
          ".ds-discussion-bottom-textArea textarea, textarea[placeholder*='评论'], textarea[placeholder*='回复']"
        )
      : null;
    const frame = localBox ? null : findCommentFrame();

    if (!localBox && !frame) {
      sendLog("warning", "评论题：页面里既没有输入框也没有讨论区 iframe，跳过");
      return false;
    }

    // 生成文字：题目素材可能在父页，也可能在 iframe 里
    let material =
      document.querySelector(".discussion-title")?.textContent ||
      document.querySelector(".text-material-wrapper")?.textContent ||
      document.querySelector(".component-htmlview")?.textContent ||
      "";
    let text = "";
    if (config && config.apiKey && config.baseUrl && config.model) {
      try {
        text = await callBackgroundAI(buildCommentPrompt(material));
        text = cleanCommentText(text);
      } catch (e) {
        sendLog("warning", `生成评论失败: ${e.message}`);
      }
    } else {
      sendLog("warning", "评论题：没有配置模型，无法生成内容");
    }
    if (!text) {
      sendLog("warning", "评论题未生成内容，跳过发布");
      return false;
    }
    sendLog("info", `评论内容（${text.split(/\s+/).length} 词）：${text.slice(0, 80)}…`);

    let ok = false;
    if (localBox) {
      await fillInput(localBox, text);
      ok = await publishLocalComment(localBox);
      if (!ok) sendLog("warning", "评论题：没找到发布按钮");
    } else {
      sendLog("info", "评论题在 iframe 内，转交子页填写发布");
      ok = await fillCommentInFrame(frame, text);
      if (!ok) sendLog("warning", "评论题：子页没有回报成功");
    }

    if (!ok) return false;
    sendLog("success", "评论已发布");
    if (settings.commentWait > 0) await waitAuto(settings.commentWait * 1000);
    return true;
  }
  // 通过 background 调 AI（复用已有消息通道）
  function callBackgroundAI(prompt) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(
        { action: "callAI", config, prompt },
        (resp) => {
          if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
          if (!resp || !resp.success) return reject(new Error(resp?.error || "AI 调用失败"));
          resolve(resp.data);
        }
      );
    });
  }

  // 可中断等待：点「停止」后马上退出，不用等满秒数
  async function waitAuto(ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (autoAbort || !autoLoopActive) return false;
      await sleep(Math.min(300, Math.max(0, end - Date.now())));
    }
    return !autoAbort;
  }
  // 自动循环的状态
  let autoLoopActive = false;
  let autoAbort = false;
  let autoLoopRounds = 0;
  let stuckRounds = 0;
  const AUTO_LOOP_MAX = 200;
  const STUCK_LIMIT = 3;

  // 面板点「开始」时的总流程
  async function handleStartFlow() {
    const settings = await loadAutoSettings();
    autoAbort = false;
    autoLoopActive = Boolean(settings.enabled);
    autoLoopRounds = 0;
    stuckRounds = 0;

    if (!autoLoopActive) {
      await legacyAnswerOnce(settings);
      return;
    }

    sendLog("info", "自动下一题已开启，开始循环");
    await runAutoRoundSafe(settings);
  }

  // 循环之外的单次答题（自动下一题关掉时）
  function legacyAnswerOnce(settings) {
    return new Promise((resolve) => {
      handleScan((scanResult) => {
        if (scanResult && scanResult.success) {
          startAnswering().then(resolve);
        } else if (scanResult?.referenceOnly) {
          resolve();
        } else {
          sendLog("warning", scanResult?.message || "扫描未发现题目");
          sendComplete();
          resolve();
        }
      });
    });
  }

  // 单轮异常保护：出错只记日志并继续，避免循环静默中断导致按钮卡在「停止」
  async function runAutoRoundSafe(settings) {
    try {
      await runAutoRound(settings);
    } catch (e) {
      sendLog("error", "循环异常：" + (e && e.message ? e.message : e));
      stuckRounds++;
      if (stuckRounds >= STUCK_LIMIT) {
        autoLoopActive = false;
        sendComplete();
        return;
      }
      await sleep(1500);
      if (autoLoopActive) await runAutoRoundSafe(settings);
    }
  }
  // 跑一轮：识别页面类型 → 作答/等待/跳过 → 提交 → 切换 → 递归
  // 扫描当前页并作答，返回是否真的填进去了东西（决定能不能提交）
  async function answerCurrentPage() {
    let hasAnswer = false;
    await new Promise((resolve) => {
      handleScan((scanResult) => {
        if (scanResult && scanResult.success) {
          startAnswering().then(() => {
            hasAnswer = true;
            resolve();
          });
        } else if (scanResult && scanResult.referenceOnly) {
          resolve();
        } else {
          sendLog("warning", (scanResult && scanResult.message) || "扫描未发现题目");
          resolve();
        }
      });
    });
    const ok = hasAnswer && answeredCount > 0;
    if (!ok) sendLog("info", "没有有效答案，跳过提交");
    return ok;
  }
  async function runAutoRound(settings) {
    if (!autoLoopActive) return;
    autoLoopRounds++;
    if (autoLoopRounds > AUTO_LOOP_MAX) {
      sendLog("warning", `达到 ${AUTO_LOOP_MAX} 轮上限，停止`);
      autoLoopActive = false;
      sendComplete();
      return;
    }

    const kind = detectPageKind();
    sendLog("info", `第 ${autoLoopRounds} 轮 · ${kind}`);

    let moved = false;

    if (kind === "video") {
      await handleVideoPage(settings);
      moved = await advanceAfterDone(settings, false);
    } else if (kind === "video_question") {
      sendLog("info", "视频混合题：先播完视频，再作答");
      await handleVideoPage(settings, { skipTailWait: true });
      moved = await advanceAfterDone(settings, await answerCurrentPage());
    } else if (kind === "oral") {
      sendLog("info", "语音题：跳过");
      moved = await advanceAfterDone(settings, false);
    } else if (kind === "comment") {
      await handleCommentPage(settings);
      moved = await advanceAfterDone(settings, false);
    } else if (kind === "vocabulary") {
      await handleVocabularyPage(settings);
      moved = await advanceAfterDone(settings, false);
    } else if (kind === "reading") {
      sendLog("info", `阅读题：停留 ${settings.readingWait} 秒`);
      if (settings.readingWait > 0) await waitAuto(settings.readingWait * 1000);
      moved = await advanceAfterDone(settings, false);
    } else if (kind === "material") {
      sendLog("info", `材料题：停留 ${settings.materialWait} 秒`);
      if (settings.materialWait > 0) await waitAuto(settings.materialWait * 1000);
      moved = await advanceAfterDone(settings, false);
    } else {
      // 普通题目：扫描 → 答题 → 有答案才提交
      moved = await advanceAfterDone(settings, await answerCurrentPage());
    }

    if (!autoLoopActive) return;

    if (!moved) {
      stuckRounds++;
      sendLog("warning", `本轮没有切换成功（${stuckRounds}/${STUCK_LIMIT}），重试`);
      if (stuckRounds >= STUCK_LIMIT) {
        sendLog("info", "连续多轮无进展，自动循环结束");
        autoLoopActive = false;
        sendComplete();
        return;
      }
      await sleep(1500);
      await runAutoRoundSafe(settings);
      return;
    }

    stuckRounds = 0;
    await sleep(1200);
    if (!autoLoopActive) return;
    await runAutoRoundSafe(settings);
  }

  // 面板的「自动下一步」按钮：只做一次推进，不重新答题
  async function runAutoAdvanceOnly() {
    const settings = await loadAutoSettings();
    await advanceAfterDone(settings, true);
    return true;
  }

  // Stop answering
  function stopAnswering() {
    isRunning = false;
    autoAbort = true;
    autoLoopActive = false;
  }

  // 逐题获取AI答案（只发送单道题目，不发送整页HTML）
  async function getAIAnswerForQuestion(question) {
    // U校园快速路径：答案已从 API 获取
    if (
      question._unipusAnswer &&
      question.answer !== null &&
      question.answer !== undefined
    ) {
      console.log(
        "[AI答题助手] 使用 U校园 API 答案:",
        JSON.stringify(question.answer)
      );
      return {
        answer: question.answer,
        explanation: "U校园服务端正解",
      };
    }

    // WeLearn 快速路径：答案已从数据 HTML 获取
    if (
      question._welearnAnswer &&
      question.answer !== null &&
      question.answer !== undefined
    ) {
      console.log(
        "[AI答题助手] 使用 WeLearn 数据 HTML 答案:",
        JSON.stringify(question.answer)
      );
      return {
        answer: question.answer,
        explanation: "WE Learn 数据正解",
      };
    }

    let prompt = `请回答以下${getTypeLabel(question.type)}：\n\n`;
    prompt += `题目：${question.text}\n\n`;

    if (question.options && question.options.length > 0) {
      prompt += "选项：\n";
      question.options.forEach((opt) => {
        prompt += `${opt.label}. ${opt.text}\n`;
      });
      prompt += "\n";
    }

    if (
      question.type === "fill" &&
      question.inputs &&
      question.inputs.length > 1
    ) {
      prompt += `（共有 ${question.inputs.length} 个空需要填写）\n\n`;
    }

    if (question.type === "banked_cloze" && question.wordBank && question.wordBank.length > 0) {
      prompt += `可选词汇（${question.wordBank.length}个）：${question.wordBank.join('、')}\n`;
      prompt += '请从可选词汇中选择最合适的词填入每个空，每个词最多用一次。\n\n';
    }

    prompt += `请严格按照JSON格式返回答案：
{
  "type": "${question.type}",
  "answer": ${
    question.type === "single"
      ? '"选项字母如B"'
      : question.type === "multiple"
      ? '["A", "C"]'
      : question.type === "banked_cloze"
      ? '["词1", "词2", ...]'
      : '["答案1", "答案2"]'
  },
  "explanation": "简短解释"
}

注意：
- 单选题answer为单个字母，如 "B"
- 多选题answer为字母数组，如 ["A", "C"]
- 选词填空answer为词语数组，按空格顺序排列，如 ["importance", "however", "therefore"]
- 填空题answer为答案数组，如 ["答案1"] 或 ["答案1", "答案2"]
- 只返回JSON，不要其他内容`;

    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(
        {
          action: "callAI",
          config,
          prompt,
        },
        (response) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }

          if (!response.success) {
            reject(new Error(response.error));
            return;
          }

          try {
            const answer = parseAIResponse(response.data);
            // 存入题库
            if (window.questionBank && answer && answer.answer) {
              window.questionBank.store('unipus', question.text, answer.answer, question.type);
            }
            resolve(answer);
          } catch (e) {
            reject(new Error("解析AI响应失败: " + e.message));
          }
        }
      );
    });
  }

  // Get AI answer for a question (legacy, kept for compatibility)
  async function getAIAnswer(question) {
    return getAIAnswerForQuestion(question);
  }

  // Build prompt for AI
  function buildPrompt(question) {
    let prompt = `题目类型: ${getTypeLabel(question.type)}\n\n`;
    prompt += `题目: ${question.text}\n\n`;

    if (question.options.length > 0) {
      prompt += "选项:\n";
      question.options.forEach((opt) => {
        prompt += `${opt.label}. ${opt.text}\n`;
      });
    }

    if (question.type === "fill") {
      prompt += `\n这是一道填空题，请给出填空的答案。`;
      if (question.inputs.length > 1) {
        prompt += `共有 ${question.inputs.length} 个空需要填写。`;
      }
    }

    return prompt;
  }

  // Get type label
  function getTypeLabel(type) {
    const labels = {
      single: "单选题",
      multiple: "多选题",
      fill: "填空题",
      banked_cloze: "选词填空题",
      translation: "翻译题",
      rewrite_sentence: "句子改写题",
      grammar_fill: "语法填空题",
    };
    return labels[type] || type;
  }

  // Parse AI response
  function parseAIResponse(responseText) {
    // Try to extract JSON from response
    let jsonStr = responseText;

    // Handle markdown code blocks
    const jsonMatch = responseText.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (jsonMatch) {
      jsonStr = jsonMatch[1];
    }

    // Try to find JSON object
    const objMatch = jsonStr.match(/\{[\s\S]*\}/);
    if (objMatch) {
      jsonStr = objMatch[0];
    }

    const parsed = JSON.parse(jsonStr);
    return parsed;
  }

  // Apply answer to question
  async function applyAnswer(question, answer) {
    switch (question.type) {
      case "single":
        await applySingleAnswer(question, answer);
        break;
      case "multiple":
        await applyMultipleAnswer(question, answer);
        break;
      case "fill":
        await applyFillAnswer(question, answer);
        break;
    }
  }

  // Apply single choice answer
  async function applySingleAnswer(question, answer) {
    const answerLetter = String(answer.answer).toUpperCase();

    for (const option of question.options) {
      if (option.label === answerLetter) {
        await clickElement(option.element);
        break;
      }
    }
  }

  // Apply multiple choice answer
  async function applyMultipleAnswer(question, answer) {
    let answers = answer.answer;
    if (typeof answers === "string") {
      answers = answers.split("").filter((c) => /[A-Z]/.test(c));
    }

    for (const option of question.options) {
      if (answers.includes(option.label)) {
        await clickElement(option.element);
        await sleep(200);
      }
    }
  }

  // Apply fill-in-the-blank answer
  async function applyFillAnswer(question, answer) {
    let answers = answer.answer;
    if (!Array.isArray(answers)) {
      answers = [answers];
    }

    for (let i = 0; i < Math.min(answers.length, question.inputs.length); i++) {
      const input = question.inputs[i];
      // 同一空位的多个可接受答案取第一个
      const value = pickFillVariant(answers[i]);

      // Focus and fill
      input.focus();
      await sleep(100);

      // Clear existing value
      input.value = "";

      // Set new value
      input.value = value;

      // Trigger events
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true }));

      await sleep(100);
    }
  }

  // Click element - 增强版，兼容 React/Vue SPA
  async function clickElement(element) {
    if (!element) {
      console.warn("[AI答题助手] clickElement: element为空");
      return;
    }


    // 1. 如果是input元素（radio/checkbox）
    if (element.tagName === "INPUT") {
      const inputType = element.type?.toLowerCase();
      if (inputType === "radio" || inputType === "checkbox") {
        // 触发完整鼠标事件序列（SPA框架需要）
        element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
        element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
        element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        element.checked = true;
        element.dispatchEvent(new Event('change', { bubbles: true }));
        element.dispatchEvent(new Event('input', { bubbles: true }));
        return;
      }
      // 非 radio/checkbox 的 input，直接用原生点击
      element.focus();
      element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      element.click();
      return;
    }

    // 2. 查找内部的input元素
    const input = element.querySelector(
      'input[type="radio"], input[type="checkbox"]'
    );
    if (input) {
      input.checked = true;
      input.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      input.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true }));
      input.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }

    // 3. 点击元素本身
    element.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        view: window,
      })
    );

    // 4. 尝试直接调用click方法
    if (typeof element.click === "function") {
      element.click();
    }

    // 5. 对于某些框架，可能需要触发mousedown/mouseup
    element.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await sleep(50);
    element.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
  }

  // Scroll to element
  function scrollToElement(element) {
    if (!element) return;
    element.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  // Highlight element - 高亮当前正在处理的题目（绿色流动光效）
  function highlightElement(element) {
    if (!element) return;

    // 保存原始样式
    element.dataset.originalOutline = element.style.outline || "";
    element.dataset.originalOutlineOffset = element.style.outlineOffset || "";
    element.dataset.originalBoxShadow = element.style.boxShadow || "";
    element.dataset.originalPosition = element.style.position || "";

    // 确保元素有定位以便添加伪元素
    if (getComputedStyle(element).position === "static") {
      element.style.position = "relative";
    }

    // 添加流动光效样式（如果还没添加）
    if (!document.getElementById("ai-answer-highlight-style")) {
      const style = document.createElement("style");
      style.id = "ai-answer-highlight-style";
      style.textContent = `
        @keyframes ai-border-flow {
          0% { background-position: 0% 50%; }
          50% { background-position: 100% 50%; }
          100% { background-position: 0% 50%; }
        }
        .ai-answer-processing {
          position: relative !important;
        }
        .ai-answer-processing::before {
          content: '';
          position: absolute;
          top: -3px;
          left: -3px;
          right: -3px;
          bottom: -3px;
          background: linear-gradient(90deg, #3b82f6, #6366f1, #8b5cf6, #6366f1, #3b82f6);
          background-size: 300% 100%;
          border-radius: 8px;
          z-index: -1;
          animation: ai-border-flow 2s ease infinite;
        }
        .ai-answer-processing::after {
          content: '';
          position: absolute;
          top: 0;
          left: 0;
          right: 0;
          bottom: 0;
          background: white;
          border-radius: 6px;
          z-index: -1;
        }
      `;
      document.head.appendChild(style);
    }

    // 应用高亮样式
    element.style.boxShadow = "0 0 20px rgba(59, 130, 246, 0.5)";
    element.style.transition = "all 0.3s ease";
    element.style.zIndex = "1";

    // 添加动画类
    element.classList.add("ai-answer-processing");
  }

  // Remove highlight - 移除高亮
  function removeHighlight(element) {
    if (!element) return;

    // 恢复原始样式
    element.style.outline = element.dataset.originalOutline || "";
    element.style.outlineOffset = element.dataset.originalOutlineOffset || "";
    element.style.boxShadow = element.dataset.originalBoxShadow || "";
    element.style.position = element.dataset.originalPosition || "";
    element.style.zIndex = "";

    // 移除动画类
    element.classList.remove("ai-answer-processing");
  }

  // ======================== 答案详情面板（已移除） ========================

  // Send log to popup
  function sendLog(level, text) {
    chrome.runtime.sendMessage({ type: "log", level, text });
  }

  // Update stats in popup
  function updateStats() {
    chrome.runtime.sendMessage({
      type: "updateStats",
      questionCount: questions.length,
      answeredCount,
    });
  }

  // Send complete message
  function sendComplete() {
    chrome.runtime.sendMessage({ type: "complete", answeredCount });
  }

  // Sleep utility
  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // SPA 路由变化时清理状态
  function resetState() {
    questions = [];
    answeredCount = 0;
    aiDetectedSelectors = null;
    welearnAnswers = null;
    updateStats();
    console.log('[AI答题助手] 页面路由已变化，状态已重置');
  }

  // 测试桥接：DOM CustomEvent + postMessage 双通道
  function testTrigger(configOverride) {
    config = configOverride || { baseUrl: '', apiKey: '', model: '' };
    questions = [];
    answeredCount = 0;
    aiDetectedSelectors = null;
    console.log('[TEST] 测试触发, config:', JSON.stringify(config));
    handleScan((scanResult) => {
      if (scanResult && scanResult.success) {
        console.log('[TEST] 扫描成功, 开始答题');
        startAnswering();
      } else {
        console.log('[TEST] 扫描失败:', scanResult?.message);
      }
    });
  }
  // 暴露到 DOM 元素上，Playwright 可触发
  document.addEventListener('ai-test-start', (e) => {
    console.log('[TEST] CustomEvent收到');
    testTrigger(e.detail || {});
  });
  window.addEventListener('message', (event) => {
    if (!event.data || typeof event.data !== 'object') return;
    if (event.data.source !== 'ai-test-harness') return;
    const msg = event.data;
    if (msg.action === 'start') {
      console.log('[TEST] postMessage收到');
      testTrigger(msg.config);
    } else if (msg.action === 'logState') {
      window.postMessage({
        source: 'ai-test-harness',
        type: 'stateReport',
        payload: {
          url: window.location.href,
          questionCount: questions.length,
          answeredCount,
          isRunning,
          templates: window.siteMatcher ? window.siteMatcher._templates?.map(t => t.siteId) : [],
        }
      }, '*');
    }
  });

  let lastUrl = window.location.href;
  window.addEventListener('hashchange', () => {
    if (window.location.href !== lastUrl) {
      lastUrl = window.location.href;
      resetState();
    }
  });
  window.addEventListener('popstate', () => {
    if (window.location.href !== lastUrl) {
      lastUrl = window.location.href;
      resetState();
    }
  });
  // 也用 MutationObserver 兜底检测 SPA 内的 URL 变化
  new MutationObserver(() => {
    if (window.location.href !== lastUrl) {
      lastUrl = window.location.href;
      resetState();
    }
  }).observe(document.body || document.documentElement, { childList: true, subtree: true });

  // Initialize
  console.log("AI自动答题助手已加载");

  // 初始化模板系统
  if (window.templateManager) {
    window.templateManager
      .init()
      .then(() => {
        console.log("模板系统初始化完成");
      })
      .catch((error) => {
        console.error("模板系统初始化失败:", error);
      });
  }

})();
