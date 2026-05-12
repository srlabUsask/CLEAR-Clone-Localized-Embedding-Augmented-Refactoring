# Testing the NiCad Clone Detective Enhanced Extension

This document provides guidance on how to test the enhanced NiCad Clone Detective extension with the new RAG-based Refactoring Assistant.

## Prerequisites

Before testing, ensure you have:

- VS Code installed (v1.96.0 or newer)
- NiCad installed and configured
- Required API keys (if testing OpenAI or Claude integration)
- Node.js 16 or higher

## Manual Testing Steps

### 1. Installation Testing

- [ ] Install all dependencies: `npm install`
- [ ] Test loading the extension in VS Code: `code --extensionDevelopmentPath=/path/to/NiCadVsCodeEnhanced`
- [ ] Verify the extension activates without errors in the VS Code console
- [ ] Check that both the Clone Detector and Refactoring Assistant views are available

### 2. Clone Detection Testing

- [ ] Open a project with known code clones (e.g., use the JHotDraw example in the RefactorAgentNicad folder)
- [ ] Configure the NiCad directory in the extension settings
- [ ] Run clone detection using the command or button
- [ ] Verify that clones are properly detected and displayed in the Clone Detector panel
- [ ] Check that clone navigation works (clicking on clone instances opens the correct files)

### 3. Integration Testing

- [ ] Click the "Send to Refactoring Assistant" button for a clone class
- [ ] Verify that the Refactoring Assistant panel opens and shows the loading state
- [ ] Check that the clone data is properly transferred between the panels
- [ ] Verify the analysis process completes and suggestions are displayed

### 4. RAG Functionality Testing

- [ ] Test the Refactoring Assistant with RAG enabled in settings
- [ ] Verify that generated suggestions reference similar patterns
- [ ] Test different AI providers (OpenAI, Claude, Ollama) if available
- [ ] Verify that the vector store and knowledge base are initialized properly

### 5. Refactoring Testing

- [ ] Review a refactoring suggestion in the assistant
- [ ] Click "Apply Refactoring" and verify the changes are correctly applied
- [ ] Test the "Explain Suggestion" feature
- [ ] Check that the code still compiles/runs after applying the changes

### 6. Ollama Integration Testing

#### Testing the Connection
1. Install and Start Ollama:
```bash
# Install Ollama (if not already installed)
curl -fsSL https://ollama.ai/install.sh | sh

# Start the Ollama service
ollama serve
```

2. Test Basic Connection:
```bash
# Run the automated test script
node src/tests/test-ollama-integration.js

# Or test manually with curl
curl http://localhost:11434/api/tags
```

#### Model Testing
Test with different models to ensure optimal performance:

1. CodeLlama (Recommended):
```bash
ollama pull codellama
```
- [ ] Test basic refactoring suggestions
- [ ] Verify JSON output format
- [ ] Check code style consistency
- [ ] Test with large code blocks

2. DeepSeek Coder:
```bash
ollama pull deepseek-coder
```
- [ ] Test complex refactoring scenarios
- [ ] Verify pattern recognition
- [ ] Check explanation quality

3. Lightweight Models (Phi-3):
```bash
ollama pull phi3
```
- [ ] Test performance on limited hardware
- [ ] Verify basic functionality
- [ ] Check response times

#### RAG Feature Testing

1. Knowledge Base:
- [ ] Verify vector store initialization
- [ ] Test similarity search functionality
- [ ] Check context enhancement in prompts

2. Pattern Recognition:
- [ ] Test detection of common patterns
- [ ] Verify pattern matching across different files
- [ ] Check language-specific pattern handling

3. Progressive Learning:
- [ ] Submit feedback on suggestions
- [ ] Verify feedback is stored
- [ ] Test improvement in subsequent suggestions

#### Error Handling

Test these error scenarios:
- [ ] Ollama service not running
- [ ] Model not installed
- [ ] Invalid JSON response
- [ ] Network timeout
- [ ] Memory limits exceeded
- [ ] Malformed code input

#### Performance Testing

Monitor and test:
- [ ] Response times for different models
- [ ] Memory usage during large refactorings
- [ ] CPU utilization
- [ ] Concurrent request handling

Use `top` or `htop` to monitor resource usage:
```bash
# Watch resource usage while running tests
watch -n 1 'ps aux | grep ollama'
```

#### Troubleshooting Guide

Common Issues and Solutions:

1. Connection Failed
```bash
# Check if Ollama is running
ps aux | grep ollama
# Restart if needed
ollama serve
```

2. Model Issues
```bash
# List installed models
ollama list
# Remove and reinstall problematic model
ollama rm codellama && ollama pull codellama
```

3. Memory Issues
```bash
# Check available memory
free -h
# Monitor Ollama memory usage
ps -o pid,rss,command | grep ollama
```

4. JSON Parsing Errors
- Check the output in the "Ollama Clone Refactor" output channel
- Verify the model's temperature settings
- Try a different code-specialized model

### 7. Feedback Mechanism Testing

- [ ] Rate a suggestion using the star rating
- [ ] Provide written feedback in the comments field
- [ ] Submit the feedback and verify it's saved
- [ ] Check that the feedback is used to improve future suggestions (may require multiple tests)

### 8. Error Handling Testing

- [ ] Test with invalid NiCad configuration
- [ ] Test with missing AI API keys
- [ ] Test with unsupported language files
- [ ] Verify appropriate error messages are shown

## Automated Testing

Run the automated tests with:

```
npm test
```

The test suite includes:

- Unit tests for core components
- Integration tests for the refactoring assistant
- Mock tests for AI providers

## Reporting Issues

If you encounter any issues during testing, please document:

1. Steps to reproduce
2. Expected behavior
3. Actual behavior
4. Console logs (if available)
5. Screenshots (if applicable)

Submit issues to the project repository or to the development team.

## Performance Metrics

While testing, pay attention to the following performance metrics:

- Time taken for clone detection
- Response time for refactoring suggestions
- Memory usage during analysis
- CPU usage during vector embedding generation

## Release Testing Checklist

Before final release:

- [ ] All manual tests passed
- [ ] All automated tests passed
- [ ] Documentation is up to date
- [ ] Performance is acceptable on target systems
- [ ] VS Code Marketplace publishing requirements met

## Troubleshooting

### Claude Integration Issues

If you're experiencing issues with the Claude/Anthropic integration, such as infinite loading or timeouts:

1. **Check API Key**: Ensure your Anthropic API key is correctly set in the VS Code settings
   ```
   nicad.anthropicApiKey = "your-anthropic-api-key"
   ```

2. **Model Compatibility**: Verify the model you've selected is available in your Anthropic account
   - For Claude 4 models (`claude-opus-4-20250514` and `claude-sonnet-4-20250514`), you need a paid account
   - Try downgrading to a more widely available model like `claude-3-opus-20240229` if needed

3. **Test Claude API directly**: Run the test script to verify your API key and connection:
   ```bash
   cd /path/to/NiCadVsCodeEnhanced
   ANTHROPIC_API_KEY=your-api-key node src/tests/test-claude-integration.js
   ```

4. **Timeout Issues**: If the API is timing out, try:
   - Increasing the timeout setting in VS Code: `nicad.timeout` (default is 300 seconds)
   - Reducing the size of the code being analyzed 
   - Checking your internet connection

5. **Fallback to Other Providers**: If Claude is not working, you can switch to:
   - OpenAI (requires API key)
   - Ollama (requires local installation)

### Debugging the Extension

If you experience infinite loading or other UI issues:

1. **Check Extension Console**: Open the Output panel in VS Code and select "NiCad Clone Detective" from the dropdown

2. **Check Developer Tools**: Press F1 and run "Developer: Toggle Developer Tools" to see console errors

3. **Reset Extension State**: 
   ```bash
   rm -rf ~/.config/Code/User/globalStorage/nicad-clone-detective
   ```

4. **Test with Minimal Configuration**:
   - Disable RAG features (`nicad.ragEnabled = false`)
   - Use a smaller codebase for testing
   - Try with the OpenAI provider instead of Claude
