# NiCad Clone Detective with Ollama RAG - Setup Guide

This guide shows you how to set up and use the NiCad Clone Detective extension with Ollama for local, privacy-focused code refactoring.

## Quick Setup (5 minutes)

### 1. Install Ollama

```bash
# Linux/macOS
curl -fsSL https://ollama.ai/install.sh | sh

# Windows (use WSL or download from ollama.ai)
```

### 2. Install and Start a Code Model

```bash
# Install CodeLlama (recommended for code refactoring)
ollama pull codellama

# Or try DeepSeek Coder (excellent for code understanding)
ollama pull deepseek-coder

# Start Ollama service
ollama serve
```

### 3. Configure VS Code Extension

1. Open VS Code Settings (Ctrl/Cmd + ,)
2. Search for "NiCad Clone Detective"
3. Set:
   - **Model Provider**: `ollama`
   - **Ollama Model**: `codellama` (or your preferred model)
   - **Ollama Endpoint**: `http://localhost:11434` (default)
   - **RAG Enabled**: `✓ checked`

### 4. Test the Setup

1. Open the **Clone Detective** panel in VS Code
2. Go to the **Refactoring Assistant** tab
3. Click **Settings** tab
4. Click **Test Ollama Connection** button
5. You should see: "Connection successful! Found X models"

## Example Usage

### 1. Detect Clones

```javascript
// File: src/utils/math.js
function calculateArea(width, height) {
    console.log("Calculating area...");
    const result = width * height;
    console.log("Area calculated");
    return result;
}

// File: src/utils/geometry.js  
function calculateVolume(length, width, height) {
    console.log("Calculating volume...");
    const result = length * width * height;
    console.log("Volume calculated");
    return result;
}
```

### 2. Get RAG-Enhanced Suggestions

The extension will analyze these duplicated patterns and suggest:

```javascript
// Refactored version with extracted logging utility
function createCalculationLogger(operation) {
    return {
        start: () => console.log(`Calculating ${operation}...`),
        end: () => console.log(`${operation} calculated`)
    };
}

function calculateArea(width, height) {
    const logger = createCalculationLogger("area");
    logger.start();
    const result = width * height;
    logger.end();
    return result;
}

function calculateVolume(length, width, height) {
    const logger = createCalculationLogger("volume");
    logger.start();
    const result = length * width * height;
    logger.end();
    return result;
}
```

## Available Models

### Code-Specialized Models
- **codellama** (7B) - Fast, good for basic refactoring
- **codellama:34b** - More powerful, better understanding
- **deepseek-coder** (6.7B) - Excellent code comprehension
- **deepseek-coder:33b** - Very capable for complex refactoring

### General-Purpose Models
- **llama3** (8B) - Good all-around performance
- **llama3:70b** - Highest quality (requires 40GB+ RAM)
- **mistral** (7B) - Fast and efficient
- **phi3** (3.8B) - Lightweight option

## Model Recommendations by Hardware

### 8GB RAM or less
```bash
ollama pull phi3          # 3.8B parameters
ollama pull codellama     # 7B parameters
```

### 16GB RAM
```bash
ollama pull deepseek-coder    # 6.7B parameters
ollama pull llama3           # 8B parameters
ollama pull mistral          # 7B parameters
```

### 32GB+ RAM
```bash
ollama pull codellama:34b      # 34B parameters
ollama pull deepseek-coder:33b # 33B parameters
```

### 64GB+ RAM (for best results)
```bash
ollama pull llama3:70b    # 70B parameters
```

## RAG Features

The extension's RAG system provides:

1. **Pattern Recognition**: Learns from your existing codebase
2. **Context-Aware Suggestions**: Uses similar code from your project
3. **Style Consistency**: Maintains your coding patterns
4. **Progressive Learning**: Improves with feedback

## Troubleshooting

### Connection Issues
```bash
# Check if Ollama is running
curl http://localhost:11434/api/tags

# Restart Ollama
ollama serve
```

### Model Issues
```bash
# List installed models
ollama list

# Pull a model if missing
ollama pull codellama

# Remove and reinstall a model
ollama rm codellama
ollama pull codellama
```

### Performance Issues
- Use smaller models (phi3, codellama) for faster responses
- Increase RAM allocation for better quality
- Consider using GPU acceleration if available

## Privacy Benefits

✅ **Code never leaves your machine**  
✅ **No API keys required**  
✅ **Works offline**  
✅ **No usage limits**  
✅ **Full control over model choice**  

## Advanced Configuration

### Custom Ollama Endpoint
If running Ollama on a different machine:
```json
{
  "nicad.ollamaEndpoint": "http://192.168.1.100:11434"
}
```

### Model-Specific Parameters
The extension automatically optimizes parameters for each model:
- Lower temperature for code models (more deterministic)
- Adjusted context windows based on model capabilities
- Custom stop tokens for better JSON output

## Next Steps

1. Try refactoring some duplicate code in your project
2. Experiment with different models to find your preference
3. Provide feedback to help the RAG system learn
4. Check the output panel for detailed suggestions

For more information, see the main README.md file.
